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
    desc: 'Disposable two-project Desktop & Hosted exercise proves code_repo tasks execute inside a real isolated git worktree branch with file-lease serialization while concurrent docs_text tasks execute cleanly with zero git worktrees created.',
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
        replayAttempt: '409 DECISION_RECEIPT_REPLAYED',
        crossProjectReceipt: '403 PROJECT_SCOPE_DENIED',
        revokedMember: '403 immediately enforced across REST + WebSocket',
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
}

initProofPack();
