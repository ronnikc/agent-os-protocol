// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/*
 * Phase 56 / Sprint 56.0.3 — Self-Contained Offline Process Flow Replay (`V9-06`).
 * Runs strictly in memory under `connect-src 'none'` with zero network requests,
 * zero external resources, zero keys, zero wallet calls, and zero inline styles.
 */
(function () {
  'use strict';

  var BANNER_TEXT =
    'Replay Fixture · Zero Network · No Live Models — all transitions run strictly in memory.';
  var OBSERVED_AT = '2026-12-30T10:00:00.000Z';
  var RESET_AT = '2026-12-30T15:00:00.000Z';

  var state = {
    stepIndex: 0,
    mode: 'flow',
    filter: 'all',
    expandedClusters: {},
    seenNodeIds: {},
    a1Approved: false,
    b1Answered: false,
    disconnected: false,
    announcement: 'Loaded Anchor A offline replay baseline (2 waiting, 2 to review, 5 working, 3 idle).',
  };

  function esc(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function stateSymbol(st) {
    if (st === 'waiting_for_user') return '!';
    if (st === 'done_to_review') return '✓';
    if (st === 'working') return '●';
    if (st === 'fenced_or_stale') return '⚠';
    return '○';
  }

  function stateLabel(st) {
    if (st === 'waiting_for_user') return 'Waiting for you';
    if (st === 'done_to_review') return 'To review';
    if (st === 'working') return 'Working';
    if (st === 'fenced_or_stale') return 'Stale / fenced';
    return 'Idle';
  }

  function buildSnapshot() {
    var deg = state.disconnected;
    var a1State = deg ? 'fenced_or_stale' : state.a1Approved ? 'working' : 'waiting_for_user';
    var b1State = deg ? 'fenced_or_stale' : state.b1Answered ? 'working' : 'waiting_for_user';
    var workState = deg ? 'fenced_or_stale' : 'working';

    var coordinators = [
      {
        id: 'coord:proj_a',
        projectId: 'proj_a',
        label: 'Project Alpha',
        agentId: 'boss-a',
        modelLabel: 'claude-opus',
        workspaceTag: 'ronnikc/proj-alpha',
        state: workState,
        elapsed: deg ? '' : 'working for 7 min',
      },
      {
        id: 'coord:proj_b',
        projectId: 'proj_b',
        label: 'Project Beta',
        agentId: 'boss-b',
        modelLabel: 'gpt-5',
        workspaceTag: 'ronnikc/proj-beta',
        state: workState,
        elapsed: deg ? '' : 'working for 5 min',
      },
    ];

    var nodes = [
      {
        id: 'node:proj_a:op_a1',
        projectId: 'proj_a',
        parentId: 'coord:proj_a',
        coordinatorId: 'coord:proj_a',
        column: 1,
        agentId: 'worker-1',
        modelLabel: 'claude-sonnet',
        workspaceTag: 'ronnikc/proj-alpha',
        title: 'A1: Scoped production deploy config change',
        state: a1State,
        statusLabel: deg ? 'offline · stale' : state.a1Approved ? 'working' : 'needs you · permission',
        blockerLabel: deg
          ? 'Stream disconnected'
          : state.a1Approved
            ? ''
            : 'Needs permission: Approve scoped config change ($0)',
        requestId: state.a1Approved ? null : 'preq_a1_perm',
        revisionDigest: state.a1Approved ? 'a100000000000002' : 'a100000000000001',
        seenByOperator: false,
        quickActions: deg ? [] : state.a1Approved ? [] : ['review_and_approve'],
      },
      {
        id: 'node:proj_a:op_a2',
        projectId: 'proj_a',
        parentId: 'coord:proj_a',
        coordinatorId: 'coord:proj_a',
        column: 1,
        agentId: 'worker-2',
        modelLabel: 'gpt-5-codex',
        workspaceTag: 'ronnikc/proj-alpha',
        title: 'A2: Schema validator unit coverage',
        state: 'done_to_review',
        statusLabel: 'done · to review',
        blockerLabel: 'Ready for review',
        requestId: null,
        revisionDigest: 'a200000000000001',
        seenByOperator: Boolean(state.seenNodeIds['node:proj_a:op_a2']),
        quickActions: deg ? [] : ['mark_seen'],
      },
      {
        id: 'node:proj_a:op_a3',
        projectId: 'proj_a',
        parentId: 'coord:proj_a',
        coordinatorId: 'coord:proj_a',
        column: 1,
        agentId: 'worker-1',
        modelLabel: 'claude-sonnet',
        workspaceTag: 'ronnikc/proj-alpha',
        title: 'A3: Fan-out coordinator for audit checks',
        state: workState,
        statusLabel: deg ? 'offline · stale' : 'working',
        blockerLabel: deg ? 'Stream disconnected' : '',
        requestId: null,
        revisionDigest: 'a300000000000001',
        seenByOperator: false,
        childCluster: { count: 3, state: 'idle' },
        quickActions: [],
      },
      {
        id: 'node:proj_a:op_a4',
        projectId: 'proj_a',
        parentId: 'coord:proj_a',
        coordinatorId: 'coord:proj_a',
        column: 1,
        agentId: 'worker-2',
        modelLabel: 'local-ollama',
        workspaceTag: 'ronnikc/proj-alpha',
        title: 'A4: Static strict-CSP audit check',
        state: workState,
        statusLabel: deg ? 'offline · stale' : 'working',
        blockerLabel: deg ? 'Stream disconnected' : '',
        requestId: null,
        revisionDigest: 'a400000000000001',
        seenByOperator: false,
        quickActions: [],
      },
      {
        id: 'node:proj_a:op_c1',
        projectId: 'proj_a',
        parentId: 'node:proj_a:op_a3',
        coordinatorId: 'coord:proj_a',
        column: 2,
        agentId: 'worker-1',
        modelLabel: 'local-ollama',
        workspaceTag: 'ronnikc/proj-alpha',
        title: 'C1: Queued nested diff verification',
        state: 'idle',
        statusLabel: 'queued',
        blockerLabel: '',
        requestId: null,
        revisionDigest: 'c100000000000001',
        seenByOperator: false,
        quickActions: [],
      },
      {
        id: 'node:proj_a:op_c2',
        projectId: 'proj_a',
        parentId: 'node:proj_a:op_a3',
        coordinatorId: 'coord:proj_a',
        column: 2,
        agentId: 'worker-2',
        modelLabel: 'local-ollama',
        workspaceTag: 'ronnikc/proj-alpha',
        title: 'C2: Queued nested ACL fixture check',
        state: 'idle',
        statusLabel: 'queued',
        blockerLabel: '',
        requestId: null,
        revisionDigest: 'c200000000000001',
        seenByOperator: false,
        quickActions: [],
      },
      {
        id: 'node:proj_a:op_c3',
        projectId: 'proj_a',
        parentId: 'node:proj_a:op_a3',
        coordinatorId: 'coord:proj_a',
        column: 2,
        agentId: 'reviewer-1',
        modelLabel: 'claude-sonnet',
        workspaceTag: 'ronnikc/proj-alpha',
        title: 'C3: Independent review approved',
        state: 'idle',
        statusLabel: 'review approved',
        blockerLabel: '',
        requestId: null,
        revisionDigest: 'c300000000000001',
        seenByOperator: false,
        quickActions: [],
      },
      {
        id: 'node:proj_b:op_b1',
        projectId: 'proj_b',
        parentId: 'coord:proj_b',
        coordinatorId: 'coord:proj_b',
        column: 1,
        agentId: 'worker-1',
        modelLabel: 'gemini-pro',
        workspaceTag: 'ronnikc/proj-beta',
        title: 'B1: Release documentation timezone format',
        state: b1State,
        statusLabel: deg ? 'offline · stale' : state.b1Answered ? 'working' : 'needs you · answer',
        blockerLabel: deg
          ? 'Stream disconnected'
          : state.b1Answered
            ? ''
            : 'Needs answer: Use UTC timestamps in summary tables?',
        requestId: state.b1Answered ? null : 'preq_b1_clarif',
        revisionDigest: state.b1Answered ? 'b100000000000002' : 'b100000000000001',
        seenByOperator: false,
        quickActions: deg ? [] : state.b1Answered ? [] : ['answer'],
      },
      {
        id: 'node:proj_b:op_b2',
        projectId: 'proj_b',
        parentId: 'coord:proj_b',
        coordinatorId: 'coord:proj_b',
        column: 1,
        agentId: 'worker-2',
        modelLabel: 'gpt-5-codex',
        workspaceTag: 'ronnikc/proj-beta',
        title: 'B2: Quota footer accessibility copy',
        state: 'done_to_review',
        statusLabel: 'done · to review',
        blockerLabel: 'Ready for review',
        requestId: null,
        revisionDigest: 'b200000000000001',
        seenByOperator: Boolean(state.seenNodeIds['node:proj_b:op_b2']),
        quickActions: deg ? [] : ['mark_seen'],
      },
      {
        id: 'node:proj_b:op_b3',
        projectId: 'proj_b',
        parentId: 'coord:proj_b',
        coordinatorId: 'coord:proj_b',
        column: 1,
        agentId: 'worker-2',
        modelLabel: 'local-ollama',
        workspaceTag: 'ronnikc/proj-beta',
        title: 'B3: Mobile 390px layout check',
        state: workState,
        statusLabel: deg ? 'offline · stale' : 'working',
        blockerLabel: deg ? 'Stream disconnected' : '',
        requestId: null,
        revisionDigest: 'b300000000000001',
        seenByOperator: false,
        quickActions: [],
      },
    ];

    var summary = { waitingForYou: 0, toReview: 0, working: 0, idle: 0, fencedOrStale: 0 };
    coordinators.concat(nodes).forEach(function (it) {
      if (it.state === 'waiting_for_user') summary.waitingForYou += 1;
      else if (it.state === 'done_to_review') summary.toReview += 1;
      else if (it.state === 'working') summary.working += 1;
      else if (it.state === 'fenced_or_stale') summary.fencedOrStale += 1;
      else summary.idle += 1;
    });

    return {
      coordinators: coordinators,
      nodes: nodes,
      summary: summary,
      streamFreshness: deg ? 'offline' : 'replay',
      observedAt: OBSERVED_AT,
    };
  }

  function syncStepButtons() {
    var btns = document.querySelectorAll('[data-step]');
    btns.forEach(function (b) {
      var idx = Number(b.getAttribute('data-step'));
      var active = idx === state.stepIndex;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function renderNode(node, coordById, nodeById, showAncestry, degraded) {
    var expanded = Boolean(state.expandedClusters[node.id]);
    var pCoord = coordById[node.coordinatorId];
    var pUnit = nodeById[node.parentId];
    var actionsHtml = '';
    if (node.childCluster) {
      actionsHtml +=
        '<button type="button" class="pf-cluster-btn pf-badge-' +
        esc(node.childCluster.state) +
        '" data-action="toggle-cluster" data-node-id="' +
        esc(node.id) +
        '" aria-expanded="' +
        (expanded ? 'true' : 'false') +
        '" data-testid="pf-cluster-toggle-' +
        esc(node.id) +
        '">+' +
        esc(String(node.childCluster.count)) +
        '</button>';
    }
    if (node.quickActions.indexOf('mark_seen') >= 0) {
      actionsHtml +=
        '<button type="button" class="pf-btn" data-action="mark-seen" data-node-id="' +
        esc(node.id) +
        '" data-testid="pf-action-mark-seen-' +
        esc(node.id) +
        '"' +
        (degraded ? ' disabled' : '') +
        '>' +
        (node.seenByOperator ? 'Marked seen' : 'Mark seen') +
        '</button>';
    }
    if (node.quickActions.indexOf('answer') >= 0) {
      actionsHtml +=
        '<button type="button" class="pf-btn" data-action="sim-answer" data-node-id="' +
        esc(node.id) +
        '" data-testid="pf-action-answer-' +
        esc(node.id) +
        '"' +
        (degraded ? ' disabled' : '') +
        '>Answer (Simulated)</button>';
    }
    if (node.quickActions.indexOf('review_and_approve') >= 0) {
      actionsHtml +=
        '<button type="button" class="pf-btn pf-btn-primary" data-action="open-receipt-dialog" data-node-id="' +
        esc(node.id) +
        '" data-testid="pf-action-approve-' +
        esc(node.id) +
        '"' +
        (degraded ? ' disabled' : '') +
        '>Review &amp; Approve (Simulated)</button>';
    }

    return (
      '<article class="pf-node pf-state-' +
      esc(node.state) +
      '" data-testid="pf-node-' +
      esc(node.id) +
      '" data-state="' +
      esc(node.state) +
      '" data-column="' +
      esc(String(node.column)) +
      '">' +
      '<div class="pf-node-head">' +
      '<span class="pf-state-badge pf-badge-' +
      esc(node.state) +
      '"><span aria-hidden="true">' +
      esc(stateSymbol(node.state)) +
      '</span> <span>' +
      esc(node.statusLabel) +
      '</span></span>' +
      '<span class="pf-workspace-pill">' +
      esc(node.workspaceTag) +
      '</span>' +
      '</div>' +
      '<h4 class="pf-node-title">' +
      esc(node.title) +
      '</h4>' +
      (showAncestry
        ? '<p class="pf-node-ancestry">' +
          esc((pCoord ? pCoord.label : node.projectId) + (pUnit ? ' › ' + pUnit.title : '')) +
          '</p>'
        : '') +
      '<div class="pf-node-meta"><span>' +
      esc(node.agentId) +
      '</span><span>' +
      esc(node.modelLabel) +
      '</span>' +
      (node.seenByOperator
        ? '<span class="pf-seen-pill" data-testid="pf-seen-badge-' +
          esc(node.id) +
          '">Seen by you (review gate unchanged)</span>'
        : '') +
      '</div>' +
      (node.blockerLabel ? '<p class="pf-blocker">' + esc(node.blockerLabel) + '</p>' : '') +
      '<div class="pf-node-actions">' +
      actionsHtml +
      '</div>' +
      '</article>'
    );
  }

  function render(focusSelector) {
    var root = document.getElementById('replay-root');
    if (!root) return;
    syncStepButtons();
    var snap = buildSnapshot();
    var coordById = {};
    snap.coordinators.forEach(function (c) {
      coordById[c.id] = c;
    });
    var nodeById = {};
    snap.nodes.forEach(function (n) {
      nodeById[n.id] = n;
    });

    var filter = state.filter;
    var includedCoord = {};
    var includedNode = {};

    if (filter === 'all') {
      snap.coordinators.forEach(function (c) {
        includedCoord[c.id] = true;
      });
      snap.nodes.forEach(function (n) {
        if (n.column === 1 || state.expandedClusters[n.parentId]) includedNode[n.id] = true;
      });
    } else {
      snap.coordinators.forEach(function (c) {
        if (c.state === filter) includedCoord[c.id] = true;
      });
      snap.nodes.forEach(function (n) {
        if (n.state !== filter) return;
        includedNode[n.id] = true;
        includedCoord[n.coordinatorId] = true;
        if (nodeById[n.parentId]) includedNode[n.parentId] = true;
      });
    }

    var visCoords = snap.coordinators.filter(function (c) {
      return Boolean(includedCoord[c.id]);
    });
    var col1 = snap.nodes.filter(function (n) {
      return n.column === 1 && Boolean(includedNode[n.id]);
    });
    var col2 = snap.nodes.filter(function (n) {
      return n.column === 2 && Boolean(includedNode[n.id]);
    });
    var visNodes = col1.concat(col2);

    var maxRows = Math.max(1, visCoords.length, col1.length, col2.length);
    var svgH = Math.max(240, maxRows * 112 + 40);
    function yFor(idx, count) {
      return count <= 0 ? Math.round(svgH / 2) : Math.round((svgH / (count + 1)) * (idx + 1));
    }
    var anchors = {};
    visCoords.forEach(function (c, i) {
      anchors[c.id] = { xRight: 260, y: yFor(i, visCoords.length) };
    });
    col1.forEach(function (n, i) {
      anchors[n.id] = { xLeft: 370, xRight: 640, y: yFor(i, col1.length) };
    });
    col2.forEach(function (n, i) {
      anchors[n.id] = { xLeft: 750, xRight: 980, y: yFor(i, col2.length) };
    });

    var deg = state.disconnected;
    var pathsHtml = snap.nodes
      .map(function (n) {
        var f = anchors[n.parentId];
        var t = anchors[n.id];
        if (!f || !t) return '';
        var midX = Math.round((f.xRight + t.xLeft) / 2);
        var d = 'M ' + f.xRight + ' ' + f.y + ' C ' + midX + ' ' + f.y + ', ' + midX + ' ' + t.y + ', ' + t.xLeft + ' ' + t.y;
        return (
          '<path d="' +
          esc(d) +
          '" class="pf-edge pf-edge--' +
          esc(n.state) +
          (deg ? ' pf-edge--static' : '') +
          '" data-edge-state="' +
          esc(n.state) +
          '"></path>'
        );
      })
      .join('');

    var bodyHtml = '';
    if (state.mode === 'flow') {
      bodyHtml =
        '<div class="pf-canvas-stage" data-testid="pf-flow-view">' +
        '<svg class="pf-edges-svg" viewBox="0 0 1000 ' +
        esc(String(svgH)) +
        '" preserveAspectRatio="none" aria-hidden="true" focusable="false">' +
        pathsHtml +
        '</svg>' +
        '<div class="pf-columns">' +
        '<div class="pf-col" role="list" aria-label="Coordinators" data-testid="pf-col-coordinators">' +
        '<div class="pf-col-heading">Coordinators (' +
        esc(String(visCoords.length)) +
        ')</div>' +
        visCoords
          .map(function (c) {
            return (
              '<div role="listitem"><article class="pf-coord pf-state-' +
              esc(c.state) +
              '" data-testid="pf-coord-' +
              esc(c.id) +
              '" data-state="' +
              esc(c.state) +
              '">' +
              '<div class="pf-node-head"><span class="pf-state-badge pf-badge-' +
              esc(c.state) +
              '"><span aria-hidden="true">' +
              esc(stateSymbol(c.state)) +
              '</span> <span>' +
              esc(stateLabel(c.state)) +
              '</span></span><span class="pf-workspace-pill">' +
              esc(c.workspaceTag) +
              '</span></div>' +
              '<h4 class="pf-node-title">' +
              esc(c.label) +
              '</h4>' +
              '<div class="pf-node-meta"><span>' +
              esc(c.agentId) +
              '</span><span>' +
              esc(c.modelLabel) +
              '</span>' +
              (c.elapsed ? '<span>' + esc(c.elapsed) + '</span>' : '') +
              '</div></article></div>'
            );
          })
          .join('') +
        '</div>' +
        '<div class="pf-col" role="list" aria-label="Work units" data-testid="pf-col-work-units">' +
        '<div class="pf-col-heading">Work Units (' +
        esc(String(col1.length)) +
        ')</div>' +
        (col1.length
          ? col1
              .map(function (n) {
                return '<div role="listitem">' + renderNode(n, coordById, nodeById, false, deg) + '</div>';
              })
              .join('')
          : '<p class="pf-col-empty">No matching work units.</p>') +
        '</div>' +
        '<div class="pf-col" role="list" aria-label="Nested fan-out tasks" data-testid="pf-col-nested">' +
        '<div class="pf-col-heading">Nested Tasks (' +
        esc(String(col2.length)) +
        ')</div>' +
        (col2.length
          ? col2
              .map(function (n) {
                return '<div role="listitem">' + renderNode(n, coordById, nodeById, true, deg) + '</div>';
              })
              .join('')
          : '<p class="pf-col-empty">Select a +N cluster badge to expand nested sub-tasks.</p>') +
        '</div>' +
        '</div></div>';
    } else {
      bodyHtml =
        '<div class="pf-board-stage" data-testid="pf-board-view">' +
        '<div><h4 class="pf-col-heading">Coordinators (' +
        esc(String(visCoords.length)) +
        ')</h4><ul class="pf-board-list">' +
        visCoords
          .map(function (c) {
            return (
              '<li><article class="pf-coord pf-state-' +
              esc(c.state) +
              '" data-testid="pf-board-coord-' +
              esc(c.id) +
              '"><div class="pf-node-head"><span class="pf-state-badge pf-badge-' +
              esc(c.state) +
              '">' +
              esc(stateLabel(c.state)) +
              '</span><span class="pf-workspace-pill">' +
              esc(c.workspaceTag) +
              '</span></div><h4 class="pf-node-title">' +
              esc(c.label) +
              '</h4></article></li>'
            );
          })
          .join('') +
        '</ul></div>' +
        '<div><h4 class="pf-col-heading">Work Items (' +
        esc(String(visNodes.length)) +
        ')</h4><ul class="pf-board-list">' +
        visNodes
          .map(function (n) {
            return '<li>' + renderNode(n, coordById, nodeById, true, deg) + '</li>';
          })
          .join('') +
        '</ul></div></div>';
    }

    root.innerHTML =
      '<section class="pf-shell" data-testid="offline-process-flow-canvas" data-stream-freshness="' +
      esc(snap.streamFreshness) +
      '" aria-label="Offline Process Flow Replay">' +
      '<div class="pf-sr-only" role="status" aria-live="polite" data-testid="pf-live-status">' +
      esc(state.announcement) +
      '</div>' +
      '<div class="pf-banner pf-banner-replay" data-testid="pf-replay-banner">' +
      esc(BANNER_TEXT) +
      '</div>' +
      (deg
        ? '<div class="pf-banner pf-banner-stale" role="alert" data-testid="pf-stale-banner">Stream disconnected (simulated). Last observed at ' +
          esc(snap.observedAt) +
          '. Animations paused and inline mutations disabled until reconnect.</div>'
        : '') +
      '<header class="pf-header">' +
      '<div class="pf-header-left">' +
      '<div class="pf-title-row"><h2 class="pf-heading">Process Flow</h2><span class="pf-count-summary" data-testid="pf-visible-total-summary">Showing ' +
      esc(String(visCoords.length + visNodes.length)) +
      ' of ' +
      esc(String(snap.coordinators.length + snap.nodes.length)) +
      ' replay records</span></div>' +
      '<div class="pf-filters" role="group" aria-label="Exception filters">' +
      '<button type="button" class="pf-filter-pill' +
      (filter === 'waiting_for_user' ? ' is-active' : '') +
      '" data-action="filter" data-filter="waiting_for_user" aria-pressed="' +
      (filter === 'waiting_for_user' ? 'true' : 'false') +
      '" data-testid="pf-filter-waiting">! ' +
      esc(String(snap.summary.waitingForYou)) +
      ' waiting for you</button>' +
      '<button type="button" class="pf-filter-pill' +
      (filter === 'done_to_review' ? ' is-active' : '') +
      '" data-action="filter" data-filter="done_to_review" aria-pressed="' +
      (filter === 'done_to_review' ? 'true' : 'false') +
      '" data-testid="pf-filter-review">✓ ' +
      esc(String(snap.summary.toReview)) +
      ' to review</button>' +
      '<button type="button" class="pf-filter-pill' +
      (filter === 'working' ? ' is-active' : '') +
      '" data-action="filter" data-filter="working" aria-pressed="' +
      (filter === 'working' ? 'true' : 'false') +
      '" data-testid="pf-filter-working">● ' +
      esc(String(snap.summary.working)) +
      ' working</button>' +
      (filter !== 'all'
        ? '<button type="button" class="pf-btn" data-action="filter" data-filter="all" data-testid="pf-filter-reset">Reset filter</button>'
        : '') +
      '</div></div>' +
      '<div class="pf-header-right">' +
      '<div class="pf-mode-toggle" role="group" aria-label="Canvas display mode">' +
      '<button type="button" class="pf-mode-btn' +
      (state.mode === 'flow' ? ' is-active' : '') +
      '" data-action="mode" data-mode="flow" aria-pressed="' +
      (state.mode === 'flow' ? 'true' : 'false') +
      '" data-testid="pf-mode-flow">Flow</button>' +
      '<button type="button" class="pf-mode-btn' +
      (state.mode === 'board' ? ' is-active' : '') +
      '" data-action="mode" data-mode="board" aria-pressed="' +
      (state.mode === 'board' ? 'true' : 'false') +
      '" data-testid="pf-mode-board">Board</button>' +
      '</div></div></header>' +
      '<div class="pf-body">' +
      bodyHtml +
      '</div>' +
      '<footer class="pf-quota-footer" data-testid="pf-quota-footer" aria-label="Spend and quota replay footer">' +
      '<div class="pf-spend-group">' +
      '<div class="pf-metric-chip" data-testid="pf-spend-confirmed"><span class="pf-metric-label">Confirmed spend</span><strong>$0.00 (reported · replay)</strong></div>' +
      '<div class="pf-metric-chip" data-testid="pf-spend-reserved"><span class="pf-metric-label">Reserved spend</span><strong>$0.00 (reported · replay)</strong></div>' +
      '</div>' +
      '<div class="pf-quotas-group">' +
      '<div class="pf-quota-provider" data-testid="pf-quota-claude-replay"><strong>Claude (Replay Fixture)</strong><div class="pf-quota-windows">' +
      '<div class="pf-quota-window"><span>5-hour window</span><progress class="pf-progress" value="38" max="100" aria-label="Claude 5-hour window 38 percent used"></progress><span class="pf-window-meta">38% used · resets ' +
      esc(RESET_AT) +
      '</span></div>' +
      '<div class="pf-quota-window"><span>Weekly window</span><span class="pf-unavail-pill">usage unavailable</span><span class="pf-window-meta">reset time unavailable</span></div>' +
      '</div></div></div>' +
      '<div class="pf-safety-group"><span class="pfr-badge-neutral" data-testid="pf-footer-wallet">Browse only · $0</span><span class="pf-obs-stamp" data-testid="pf-observed-at">Observed ' +
      esc(snap.observedAt) +
      '</span></div>' +
      '</footer></section>';

    if (focusSelector) {
      var target = root.querySelector(focusSelector);
      if (target && typeof target.focus === 'function') target.focus();
    }
  }

  function openSimulatedReceiptDialog(triggerBtn) {
    var existing = document.querySelector('dialog[data-pfr-dialog]');
    if (existing) existing.remove();
    var dlg = document.createElement('dialog');
    dlg.className = 'pf-dialog';
    dlg.setAttribute('data-pfr-dialog', 'true');
    dlg.setAttribute('data-testid', 'pf-preflight-dialog');
    dlg.setAttribute('aria-labelledby', 'pfr-dlg-title');
    dlg.innerHTML =
      '<form class="pf-dialog-form">' +
      '<h2 id="pfr-dlg-title" class="pf-dialog-title">Simulated Scoped DecisionReceipt (In Memory Only)</h2>' +
      '<dl class="pf-preflight-dl">' +
      '<dt>Target</dt><dd>A1: Scoped production deploy config change</dd>' +
      '<dt>Boundary</dt><dd>Replay Fixture · Zero Network · No Live Models · No private keys</dd>' +
      '<dt>Effect</dt><dd>Transitions A1 waiting_for_user → working (2/2/5/3/0 → 1/2/6/3/0) strictly in memory.</dd>' +
      '</dl>' +
      '<div class="pf-dialog-actions">' +
      '<button type="button" class="pf-btn" data-testid="pf-dialog-cancel" data-pfr-cancel>Cancel</button>' +
      '<button type="submit" class="pf-btn pf-btn-primary" data-testid="pf-dialog-submit">Apply Simulated Receipt</button>' +
      '</div></form>';
    document.body.appendChild(dlg);
    dlg.querySelector('[data-pfr-cancel]').addEventListener('click', function () {
      dlg.close();
    });
    dlg.querySelector('form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      state.a1Approved = true;
      state.stepIndex = 3;
      state.announcement = 'Applied simulated DecisionReceipt to A1 (1 waiting, 2 to review, 6 working, 3 idle).';
      dlg.close();
      render('[data-testid="pf-filter-waiting"]');
    });
    dlg.addEventListener('close', function () {
      dlg.remove();
      if (triggerBtn && triggerBtn.isConnected) triggerBtn.focus();
    });
    dlg.showModal();
  }

  function applyStep(idx) {
    state.stepIndex = idx;
    state.expandedClusters = idx >= 1 ? { 'node:proj_a:op_a3': true } : {};
    state.seenNodeIds = idx >= 2 ? { 'node:proj_a:op_a2': true } : {};
    state.a1Approved = idx >= 3;
    state.b1Answered = false;
    state.disconnected = idx >= 4;
    state.announcement = 'Applied replay step ' + String(idx + 1) + '.';
    render();
  }

  document.addEventListener('click', function (ev) {
    var target = ev.target && ev.target.closest ? ev.target.closest('button') : null;
    if (!target) return;

    if (target.hasAttribute('data-step')) {
      applyStep(Number(target.getAttribute('data-step')));
      return;
    }
    var action = target.getAttribute('data-action');
    if (action === 'reset-replay') {
      state.mode = 'flow';
      state.filter = 'all';
      applyStep(0);
      return;
    }
    if (action === 'filter') {
      var nextF = target.getAttribute('data-filter') || 'all';
      state.filter = state.filter === nextF && nextF !== 'all' ? 'all' : nextF;
      state.announcement = 'Updated filter to ' + state.filter + '.';
      render('[data-testid="' + target.getAttribute('data-testid') + '"]');
      return;
    }
    if (action === 'mode') {
      state.mode = target.getAttribute('data-mode') === 'board' ? 'board' : 'flow';
      state.announcement = 'Switched to ' + state.mode + ' view.';
      render('[data-testid="pf-mode-' + state.mode + '"]');
      return;
    }
    if (action === 'toggle-cluster') {
      var nid = target.getAttribute('data-node-id');
      if (nid) {
        state.expandedClusters[nid] = !state.expandedClusters[nid];
        state.stepIndex = Math.max(state.stepIndex, 1);
        state.announcement = state.expandedClusters[nid]
          ? 'Expanded +3 nested tasks under A3.'
          : 'Collapsed +3 nested tasks under A3.';
        render('[data-testid="pf-cluster-toggle-' + nid + '"]');
      }
      return;
    }
    if (action === 'mark-seen') {
      var seenId = target.getAttribute('data-node-id');
      if (seenId) {
        state.seenNodeIds[seenId] = true;
        state.stepIndex = Math.max(state.stepIndex, 2);
        state.announcement = 'Marked ' + seenId + ' seen in memory (toReview remains 2).';
        render('[data-testid="pf-action-mark-seen-' + seenId + '"]');
      }
      return;
    }
    if (action === 'sim-answer') {
      state.b1Answered = true;
      state.announcement = 'Simulated clarification answer on B1 in memory (zero approval or spend authority created).';
      render('[data-testid="pf-filter-waiting"]');
      return;
    }
    if (action === 'open-receipt-dialog') {
      openSimulatedReceiptDialog(target);
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      render();
    });
  } else {
    render();
  }
})();
