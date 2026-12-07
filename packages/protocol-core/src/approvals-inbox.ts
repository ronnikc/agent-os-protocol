// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Human-in-the-Loop Approvals Inbox Aggregator (Phase 8 Sprint 8.4.0)
 *
 * Normalizes pending human approval gates across all 6 Agent OS subsystems into
 * one prioritized inbox:
 *   1. lobby    — Lobby hand-raises & human decision requests
 *   2. loop     — Paused Durable Loop checkpoints (commit/merge/deploy/scope-change)
 *   3. skill    — Pending Self-Learning Skill Studio patch proposals
 *   4. handoff  — Pending Maker-Checker typed handoff reviews
 *   5. sandbox  — Pending Local Sandbox visual diffs awaiting apply/undo
 *   6. finops   — FinOps spend threshold / single-call pause warnings
 */

export type UnifiedApprovalSource = 'lobby' | 'loop' | 'skill' | 'handoff' | 'sandbox' | 'finops';

export interface UnifiedApprovalItem {
  id: string;
  source: UnifiedApprovalSource;
  sourceId: string;
  title: string;
  summary: string;
  agent: string;
  actionLabel?: string;
  createdAt: string;
  priority: 'high' | 'normal';
  metadata?: Record<string, unknown>;
}

export interface UnifiedApprovalsInput {
  lobbyRequests?: Array<{
    request_id?: string;
    id?: string;
    title?: string;
    description?: string;
    agent_display_name?: string;
    agent_id?: string;
    from?: string;
    status?: string;
    created_at?: string;
    mandate_ref?: string;
    terms?: Record<string, unknown>;
    terms_digest?: string;
  }>;
  loopRuns?: Array<{
    runId: string;
    status: string;
    pendingAction?: string;
    spec?: { goal?: string };
    updatedAt?: string;
  }>;
  skillProposals?: Array<{
    id: string;
    skillSlug: string;
    status: string;
    rationale?: string;
    proposedRule?: string;
    createdAt?: string;
  }>;
  handoffs?: Array<{
    handoffId: string;
    taskId?: string;
    fromAgent: string;
    toAgent: string;
    status: string;
    summary?: string;
    createdAt?: string;
  }>;
  sandboxDiffs?: Array<{
    taskId: string;
    changedFiles: string[];
    agent?: string;
    createdAt?: string;
  }>;
  finopsAlerts?: Array<{
    id: string;
    title: string;
    summary: string;
    createdAt?: string;
  }>;
}

export interface UnifiedApprovalsInbox {
  items: UnifiedApprovalItem[];
  totalPending: number;
  countsBySource: Record<UnifiedApprovalSource, number>;
}

export function buildUnifiedApprovalsInbox(input: UnifiedApprovalsInput = {}): UnifiedApprovalsInbox {
  const items: UnifiedApprovalItem[] = [];
  const countsBySource: Record<UnifiedApprovalSource, number> = {
    lobby: 0,
    loop: 0,
    skill: 0,
    handoff: 0,
    sandbox: 0,
    finops: 0,
  };

  for (const r of input.lobbyRequests ?? []) {
    if (r.status && r.status !== 'pending') continue;
    const sourceId = String(r.request_id || r.id || '');
    if (!sourceId) continue;
    items.push({
      id: `lobby:${sourceId}`,
      source: 'lobby',
      sourceId,
      title: r.title || 'Lobby Approval Request',
      summary: (r.description || '').slice(0, 300),
      agent: r.agent_display_name || r.agent_id || r.from || 'agent',
      createdAt: r.created_at || new Date().toISOString(),
      priority: 'high',
      ...(r.mandate_ref || r.terms_digest || r.terms
        ? {
            metadata: {
              ...(r.mandate_ref ? { mandate_ref: r.mandate_ref } : {}),
              ...(r.terms_digest ? { terms_digest: r.terms_digest } : {}),
              ...(r.terms ? { terms: r.terms } : {}),
            },
          }
        : {}),
    });
    countsBySource.lobby += 1;
  }

  for (const run of input.loopRuns ?? []) {
    if (!run.pendingAction) continue;
    items.push({
      id: `loop:${run.runId}`,
      source: 'loop',
      sourceId: run.runId,
      title: `Loop Checkpoint: ${run.pendingAction}`,
      summary: run.spec?.goal || `Durable loop ${run.runId} awaiting ${run.pendingAction} approval.`,
      agent: 'loop-driver',
      actionLabel: run.pendingAction,
      createdAt: run.updatedAt || new Date().toISOString(),
      priority: 'high',
      metadata: { pendingAction: run.pendingAction },
    });
    countsBySource.loop += 1;
  }

  for (const p of input.skillProposals ?? []) {
    if (p.status !== 'pending_review') continue;
    items.push({
      id: `skill:${p.id}`,
      source: 'skill',
      sourceId: p.id,
      title: `Skill Proposal: ${p.skillSlug}`,
      summary: p.rationale || p.proposedRule || 'Self-learning skill refinement awaiting review.',
      agent: 'self-learning',
      createdAt: p.createdAt || new Date().toISOString(),
      priority: 'normal',
      metadata: { skillSlug: p.skillSlug },
    });
    countsBySource.skill += 1;
  }

  for (const h of input.handoffs ?? []) {
    if (h.status !== 'pending_review') continue;
    items.push({
      id: `handoff:${h.handoffId}`,
      source: 'handoff',
      sourceId: h.handoffId,
      title: `Handoff Review: ${h.fromAgent} → ${h.toAgent}`,
      summary: h.summary || `Maker-Checker handoff for task ${h.taskId || h.handoffId}.`,
      agent: h.fromAgent,
      createdAt: h.createdAt || new Date().toISOString(),
      priority: 'normal',
      metadata: { taskId: h.taskId, toAgent: h.toAgent },
    });
    countsBySource.handoff += 1;
  }

  for (const s of input.sandboxDiffs ?? []) {
    if (!s.changedFiles?.length) continue;
    items.push({
      id: `sandbox:${s.taskId}`,
      source: 'sandbox',
      sourceId: s.taskId,
      title: `Sandbox Diff (${s.changedFiles.length} file${s.changedFiles.length === 1 ? '' : 's'})`,
      summary: s.changedFiles.slice(0, 6).join(', '),
      agent: s.agent || 'sandbox',
      createdAt: s.createdAt || new Date().toISOString(),
      priority: 'high',
    });
    countsBySource.sandbox += 1;
  }

  for (const f of input.finopsAlerts ?? []) {
    items.push({
      id: `finops:${f.id}`,
      source: 'finops',
      sourceId: f.id,
      title: f.title,
      summary: f.summary,
      agent: 'finops-guard',
      createdAt: f.createdAt || new Date().toISOString(),
      priority: 'high',
    });
    countsBySource.finops += 1;
  }

  items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority === 'high' ? -1 : 1;
    return (b.createdAt || '').localeCompare(a.createdAt || '');
  });

  return {
    items,
    totalPending: items.length,
    countsBySource,
  };
}
