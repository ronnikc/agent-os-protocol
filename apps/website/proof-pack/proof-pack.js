// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Interactive tabs & clipboard helper for /proof-pack/ (strict script-src 'self', connect-src 'none').
 */

const WITNESS_STAGES = Object.freeze({
  dag: {
    title: 'Root Thread, Deterministic Boss Resolution & Durable Outbox',
    desc: 'Creating a Project atomically provisions its private Root Thread, persists an explicit Project Boss policy (never silently falling back to a global Lobby Boss), validates the specialist Task DAG (blocking cycles, self-review, and off-roster agents), and dispatches work through a fencing-token durable outbox (409 WORK_UNIT_FENCED on stale completions).',
    code: JSON.stringify(
      {
        evidenceClass: '[CI-FIXTURE] + [NATIVE-CANDIDATE]',
        projects: ['proj_code_repo (private)', 'proj_docs_text (private)'],
        bossResolution: 'explicit project.boss_agent_id (zero silent Lobby Boss fallback)',
        outbox: { fencingToken: 2, staleCompletionStatus: 409, dedupByResultId: true },
        mcpToolsExposed: 21,
        reproduce: 'npm run verify-phase47',
      },
      null,
      2,
    ),
  },
  worktree: {
    title: 'Real Git Worktree for code_repo vs Zero Worktree for docs_text',
    desc: 'Desktop creates an isolated Git worktree for code tasks. Text drafts require no worktree. The local draft action produces a proposal for review. It does not edit files or mark tests as passed.',
    code: JSON.stringify(
      {
        evidenceClass: '[NATIVE-CANDIDATE] (disposable git repo)',
        codeRepoProject: { worktreeCreated: true, branchIsolated: true, fileLeaseSerialized: true },
        docsTextProject: { worktreeCreated: false, isolatedDelivery: true },
        reproduce: 'npm run verify-phase47-projects-orchestration',
      },
      null,
      2,
    ),
  },
  receipt: {
    title: 'Scoped Requests & Single-Use Ed25519 DecisionReceipts',
    desc: 'Cross-boundary escalations pause the work unit until an authorized human signs a scope-bound DecisionReceipt. Wrong signer, wrong scope, revoked membership, and receipt replay all fail closed before resuming execution.',
    code: JSON.stringify(
      {
        evidenceClass: '[CI-FIXTURE]',
        receiptAlgorithm: 'Ed25519 (pinned verifier)',
        replayAttempt: '409 on repeat submission',
        crossProjectReceipt: 'Rejected before execution',
        revokedMember: 'Project access refused',
      },
      null,
      2,
    ),
  },
  context: {
    title: 'Canonical project:<id> Scoped Context & Revocation Eviction',
    desc: 'Two concurrent private Projects sharing overlapping specialists verify zero canary leakage across HTTP and MCP queries. Root Boss is blocked from private child threads, empty ACL intersections deny all, and membership revocation evicts search visibility immediately.',
    code: JSON.stringify(
      {
        evidenceClass: '[CI-FIXTURE]',
        canaryCrossProjectLeak: 0,
        rootBossPrivateChildAccess: '403 DENIED',
        emptyAclIntersection: '403 CONTEXT_ACL_EMPTY_INTERSECTION',
        mcpDefaultResidency: 'external_provider (blocks local_only items)',
        reproduce: 'npm run verify-phase47-projects-context-and-forge',
      },
      null,
      2,
    ),
  },
});

export function initProofPack(doc = globalThis.document) {
  if (!doc) return;
  const tablist = doc.getElementById('pp-witness-tabs');
  const panel = doc.getElementById('pp-witness-panel');
  const titleEl = doc.getElementById('pp-stage-title');
  const descEl = doc.getElementById('pp-stage-desc');
  const codeEl = doc.getElementById('pp-stage-code');
  const copyStatus = doc.getElementById('pp-copy-status');

  if (tablist && panel && titleEl && descEl && codeEl) {
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    const activate = (tab) => {
      const key = tab.getAttribute('data-pp-stage') || 'dag';
      const data = WITNESS_STAGES[key] || WITNESS_STAGES.dag;
      for (const t of tabs) {
        const selected = t === tab;
        t.setAttribute('aria-selected', selected ? 'true' : 'false');
        t.tabIndex = selected ? 0 : -1;
      }
      panel.setAttribute('aria-labelledby', tab.id);
      titleEl.textContent = data.title;
      descEl.textContent = data.desc;
      codeEl.textContent = data.code;
    };

    tablist.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('[role="tab"]');
      if (btn) activate(btn);
    });

    tablist.addEventListener('keydown', (e) => {
      const idx = tabs.indexOf(doc.activeElement);
      if (idx < 0) return;
      let next = null;
      if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      if (next !== null) {
        e.preventDefault();
        tabs[next].focus();
        activate(tabs[next]);
      }
    });
  }

  for (const btn of doc.querySelectorAll('[data-pp-copy]')) {
    btn.addEventListener('click', async () => {
      const text = btn.getAttribute('data-pp-copy') || '';
      const targetId = btn.getAttribute('data-pp-status-id') || 'pp-copy-status';
      const statusEl = doc.getElementById(targetId) || copyStatus;
      try {
        await navigator.clipboard.writeText(text);
        if (statusEl) statusEl.textContent = `Copied: ${text}`;
      } catch {
        if (statusEl) statusEl.textContent = `Copy manually: ${text}`;
      }
    });
  }

  // Phase 48 Sprint 48.0.1 — Offline PR #827 Event-History Replay (connect-src 'none')
  const REPLAY_827 = {
    forward: {
      changed: 'PR #827 enforced project boundaries, verified local learning, and hardened release checks (bb4105aa reviewed → e567cd8f merged).',
      blocking: 'No failing checks on e567cd8f. Deployment finished — awaiting live /health probes per service.',
      cost: 'Bundled offline replay · 0 network calls · $0 spend · zero credentials or model account required.',
      next: 'Verify each service /health matches e567cd8f or inspect the reversed safety scenario above.',
      verdict: 'Verdict: awaiting_live_probe (AWAITING_LIVE_PROBE) — An earlier revision (d07ea7e4) timed out 94 seconds after bb4105aa passed; retained in test-reliability history.',
      timeline: [
        '01:05:35 (UTC+7) — Windows passed on reviewed revision bb4105aa',
        '01:06:15 (UTC+7) — PR #827 merged to main as e567cd8f',
        '01:07:09 (UTC+7) — Late Windows timeout on earlier revision d07ea7e4 (+94s after reviewed pass)',
        '01:27:28 (UTC+7) — Windows passed on merged revision e567cd8f',
        '01:30:10 (UTC+7) — Deployment finished — awaiting live probe per service',
      ].join('\n'),
    },
    out_of_order: {
      changed: 'Identical PR #827 revisions (bb4105aa reviewed → e567cd8f merged) delivered out-of-order (late earlier timeout first, reviewed pass last).',
      blocking: 'No failing checks on e567cd8f. Order-independent reconciler yields the exact same verdict and keeps d07ea7e4 in reliability history.',
      cost: 'Bundled offline replay · 0 network calls · $0 spend · zero credentials or model account required.',
      next: 'Compare with Forward Timeline — verdicts match identically regardless of arrival order.',
      verdict: 'Verdict: awaiting_live_probe (AWAITING_LIVE_PROBE) — Order-independent match with Forward Timeline.',
      timeline: [
        '[Arrived #1] 01:07:09 (UTC+7) — Earlier revision d07ea7e4 timed out',
        '[Arrived #2] 01:30:10 (UTC+7) — Deployment workflow succeeded (awaiting live probe)',
        '[Arrived #3] 01:06:15 (UTC+7) — PR #827 merged as e567cd8f',
        '[Arrived #4] 01:27:28 (UTC+7) — Windows passed on merged e567cd8f',
        '[Arrived #5] 01:05:35 (UTC+7) — Windows passed on reviewed bb4105aa',
      ].join('\n'),
    },
    reversed: {
      changed: 'Reversed safety check: current revision e567cd8f FAILED CI / Windows while earlier revision d07ea7e4 later reported green.',
      blocking: 'BLOCKED_REQUIRED_CHECK_FAILED — Required check "CI / Windows" failed on current revision e567cd8f. Stale green from d07ea7e4 CANNOT clear it.',
      cost: 'Bundled offline replay · 0 network calls · $0 spend · zero credentials or model account required.',
      next: 'Repair the failing current-revision check in an isolated worktree and re-verify before merging.',
      verdict: 'Verdict: blocked_required_check_failed (BLOCKED_REQUIRED_CHECK_FAILED) — Late green from earlier commit d07ea7e4 refused.',
      timeline: [
        '01:05:35 (UTC+7) — [Reversed] Windows timed out on reviewed revision bb4105aa',
        '01:06:15 (UTC+7) — [Reversed] Current revision e567cd8f failed CI / Windows',
        '01:07:09 (UTC+7) — [Reversed] Late green arrived for earlier revision d07ea7e4 (REFUSED to clear current failure)',
      ].join('\n'),
    },
  };
  const replayBtns = [...doc.querySelectorAll('[data-pp-replay-mode]')];
  if (replayBtns.length) {
    const setReplay = (mode) => {
      const data = REPLAY_827[mode] || REPLAY_827.forward;
      for (const b of replayBtns) {
        const active = b.getAttribute('data-pp-replay-mode') === mode;
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
        b.className = active ? 'p41-btn-primary' : 'p41-btn-secondary';
      }
      const setTxt = (id, v) => {
        const el = doc.getElementById(id);
        if (el) el.textContent = v;
      };
      setTxt('pp-r827-changed', data.changed);
      setTxt('pp-r827-blocking', data.blocking);
      setTxt('pp-r827-cost', data.cost);
      setTxt('pp-r827-next', data.next);
      setTxt('pp-r827-verdict', data.verdict);
      setTxt('pp-r827-timeline', data.timeline);
    };
    for (const b of replayBtns) {
      b.addEventListener('click', () => setReplay(b.getAttribute('data-pp-replay-mode') || 'forward'));
    }
  }
}

initProofPack();
