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

import { computeRequestTermsDigest } from './decision-receipts.js';

export type UnifiedApprovalSource = 'lobby' | 'loop' | 'skill' | 'handoff' | 'sandbox' | 'finops' | 'job_trial' | 'clarification';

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
  /** Deterministic SHA-256 hex digest of the exact terms shown for this approval item. */
  terms_digest: string;
  metadata?: Record<string, unknown>;
}

export function computeUnifiedApprovalTermsDigest(item: {
  source: UnifiedApprovalSource;
  sourceId: string;
  title: string;
  summary: string;
  agent: string;
  actionLabel?: string;
  mandate_ref?: string;
  metadata?: Record<string, unknown>;
}): string {
  const { terms_digest: _ignored, ...cleanMeta } = (item.metadata ?? {}) as Record<string, unknown>;
  return computeRequestTermsDigest({
    title: item.title,
    category: `unified:${item.source}`,
    mandate_ref: item.mandate_ref,
    terms: {
      source: item.source,
      sourceId: item.sourceId,
      summary: item.summary,
      agent: item.agent,
      ...(item.actionLabel ? { actionLabel: item.actionLabel } : {}),
      ...(Object.keys(cleanMeta).length > 0 ? { metadata: cleanMeta } : {}),
    },
  });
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
    skillSlug?: string;
    targetSkillSlug?: string;
    status: string;
    rationale?: string;
    proposedRule?: string;
    proposedRuleMarkdown?: string;
    createdAt?: string;
  }>;
  handoffs?: Array<{
    id?: string;
    handoffId?: string;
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
  /** Deduplicated exceptions from delegated `v5.5.0` Job Trial draft report runs. */
  jobTrialExceptions?: Array<{
    delegationId: string;
    occurrenceKey: string;
    trialId: string;
    title: string;
    reason: string;
    actualOutputSummary: string;
    proposedNextStep: string;
    createdAt?: string;
  }>;
  /** Phase 57 (`V9-10`): Pending project clarification requests carried into Personal Decisions. */
  clarifications?: Array<{
    requestId: string;
    projectId: string;
    threadId: string;
    title: string;
    summary: string;
    agent: string;
    category: string;
    revisionDigest: string;
    createdAt?: string;
  }>;
}

export interface UnifiedApprovalsInbox {
  items: UnifiedApprovalItem[];
  totalPending: number;
  countsBySource: Partial<Record<UnifiedApprovalSource, number>> & Record<'lobby' | 'loop' | 'skill' | 'handoff' | 'sandbox' | 'finops', number>;
}

export function buildUnifiedApprovalsInbox(input: UnifiedApprovalsInput = {}): UnifiedApprovalsInbox {
  const items: UnifiedApprovalItem[] = [];
  const countsBySource: UnifiedApprovalsInbox['countsBySource'] = {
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
    const title = r.title || 'Lobby Approval Request';
    const summary = (r.description || '').slice(0, 300);
    const agent = r.agent_display_name || r.agent_id || r.from || 'agent';
    const digest =
      r.terms_digest ||
      computeRequestTermsDigest({
        title,
        category: 'general',
        description: r.description || '',
        mandate_ref: r.mandate_ref,
        terms: r.terms,
      });
    items.push({
      id: `lobby:${sourceId}`,
      source: 'lobby',
      sourceId,
      title,
      summary,
      agent,
      createdAt: r.created_at || new Date().toISOString(),
      priority: 'high',
      terms_digest: digest,
      metadata: {
        ...(r.mandate_ref ? { mandate_ref: r.mandate_ref } : {}),
        ...(r.terms ? { terms: r.terms } : {}),
        terms_digest: digest,
      },
    });
    countsBySource.lobby += 1;
  }

  for (const run of input.loopRuns ?? []) {
    if (!run.pendingAction) continue;
    const title = `Loop Checkpoint: ${run.pendingAction}`;
    const summary = run.spec?.goal || `Durable loop ${run.runId} awaiting ${run.pendingAction} approval.`;
    const metadata = { pendingAction: run.pendingAction };
    const digest = computeUnifiedApprovalTermsDigest({
      source: 'loop',
      sourceId: run.runId,
      title,
      summary,
      agent: 'loop-driver',
      actionLabel: run.pendingAction,
      metadata,
    });
    items.push({
      id: `loop:${run.runId}`,
      source: 'loop',
      sourceId: run.runId,
      title,
      summary,
      agent: 'loop-driver',
      actionLabel: run.pendingAction,
      createdAt: run.updatedAt || new Date().toISOString(),
      priority: 'high',
      terms_digest: digest,
      metadata: { ...metadata, terms_digest: digest },
    });
    countsBySource.loop += 1;
  }

  for (const p of input.skillProposals ?? []) {
    if (p.status !== 'pending_review') continue;
    const slug = p.targetSkillSlug || p.skillSlug || p.id;
    const rule = p.proposedRuleMarkdown || p.proposedRule;
    const title = `Skill Proposal: ${slug}`;
    const summary = p.rationale || rule || 'Self-learning skill refinement awaiting review.';
    const metadata = {
      skillSlug: slug,
      ...(rule ? { proposedRule: rule } : {}),
    };
    const digest = computeUnifiedApprovalTermsDigest({
      source: 'skill',
      sourceId: p.id,
      title,
      summary,
      agent: 'self-learning',
      metadata,
    });
    items.push({
      id: `skill:${p.id}`,
      source: 'skill',
      sourceId: p.id,
      title,
      summary,
      agent: 'self-learning',
      createdAt: p.createdAt || new Date().toISOString(),
      priority: 'normal',
      terms_digest: digest,
      metadata: { ...metadata, terms_digest: digest },
    });
    countsBySource.skill += 1;
  }

  for (const h of input.handoffs ?? []) {
    if (h.status !== 'pending_review') continue;
    const hid = h.id || h.handoffId || '';
    if (!hid) continue;
    const title = `Handoff Review: ${h.fromAgent} → ${h.toAgent}`;
    const summary = h.summary || `Maker-Checker handoff for task ${h.taskId || hid}.`;
    const metadata = { taskId: h.taskId, toAgent: h.toAgent };
    const digest = computeUnifiedApprovalTermsDigest({
      source: 'handoff',
      sourceId: hid,
      title,
      summary,
      agent: h.fromAgent,
      metadata,
    });
    items.push({
      id: `handoff:${hid}`,
      source: 'handoff',
      sourceId: hid,
      title,
      summary,
      agent: h.fromAgent,
      createdAt: h.createdAt || new Date().toISOString(),
      priority: 'normal',
      terms_digest: digest,
      metadata: { ...metadata, terms_digest: digest },
    });
    countsBySource.handoff += 1;
  }

  for (const s of input.sandboxDiffs ?? []) {
    if (!s.changedFiles?.length) continue;
    const sortedFiles = [...s.changedFiles].sort();
    const title = `Sandbox Diff (${sortedFiles.length} file${sortedFiles.length === 1 ? '' : 's'})`;
    const summary = sortedFiles.slice(0, 6).join(', ');
    const metadata = { changedFiles: sortedFiles };
    const digest = computeUnifiedApprovalTermsDigest({
      source: 'sandbox',
      sourceId: s.taskId,
      title,
      summary,
      agent: s.agent || 'sandbox',
      metadata,
    });
    items.push({
      id: `sandbox:${s.taskId}`,
      source: 'sandbox',
      sourceId: s.taskId,
      title,
      summary,
      agent: s.agent || 'sandbox',
      createdAt: s.createdAt || new Date().toISOString(),
      priority: 'high',
      terms_digest: digest,
      metadata: { ...metadata, terms_digest: digest },
    });
    countsBySource.sandbox += 1;
  }

  for (const f of input.finopsAlerts ?? []) {
    const digest = computeUnifiedApprovalTermsDigest({
      source: 'finops',
      sourceId: f.id,
      title: f.title,
      summary: f.summary,
      agent: 'finops-guard',
    });
    items.push({
      id: `finops:${f.id}`,
      source: 'finops',
      sourceId: f.id,
      title: f.title,
      summary: f.summary,
      agent: 'finops-guard',
      createdAt: f.createdAt || new Date().toISOString(),
      priority: 'high',
      terms_digest: digest,
      metadata: { terms_digest: digest },
    });
    countsBySource.finops += 1;
  }

  const seenJobTrialKeys = new Set<string>();
  for (const ex of input.jobTrialExceptions ?? []) {
    const dedupKey = `${ex.delegationId}:${ex.occurrenceKey}`;
    if (!ex.delegationId || !ex.occurrenceKey || seenJobTrialKeys.has(dedupKey)) continue;
    seenJobTrialKeys.add(dedupKey);
    const title = ex.title || `Job Trial Exception: ${ex.delegationId}`;
    const summary = `${ex.reason} | Next: ${ex.proposedNextStep}`.slice(0, 400);
    const metadata = {
      delegationId: ex.delegationId,
      occurrenceKey: ex.occurrenceKey,
      trialId: ex.trialId,
      reason: ex.reason,
      actualOutputSummary: ex.actualOutputSummary,
      proposedNextStep: ex.proposedNextStep,
    };
    const digest = computeUnifiedApprovalTermsDigest({
      source: 'job_trial',
      sourceId: dedupKey,
      title,
      summary,
      agent: 'job-trial-runner',
      actionLabel: 'review_exception',
      metadata,
    });
    items.push({
      id: `job_trial:${dedupKey}`,
      source: 'job_trial',
      sourceId: dedupKey,
      title,
      summary,
      agent: 'job-trial-runner',
      actionLabel: 'review_exception',
      createdAt: ex.createdAt || new Date().toISOString(),
      priority: 'high',
      terms_digest: digest,
      metadata: { ...metadata, terms_digest: digest },
    });
    countsBySource.job_trial = (countsBySource.job_trial ?? 0) + 1;
  }

  for (const cl of input.clarifications ?? []) {
    if (!cl.requestId || !cl.projectId || !cl.threadId) continue;
    const title = cl.title || `Clarification: ${cl.requestId}`;
    const summary = String(cl.summary || '').slice(0, 400);
    const metadata = {
      requestId: cl.requestId,
      projectId: cl.projectId,
      threadId: cl.threadId,
      category: cl.category,
      revisionDigest: cl.revisionDigest,
      clarificationOnly: true,
    };
    const digest = computeUnifiedApprovalTermsDigest({
      source: 'clarification',
      sourceId: cl.requestId,
      title,
      summary,
      agent: cl.agent || 'agent',
      actionLabel: 'answer_clarification',
      metadata,
    });
    items.push({
      id: `clarification:${cl.requestId}`,
      source: 'clarification',
      sourceId: cl.requestId,
      title,
      summary,
      agent: cl.agent || 'agent',
      actionLabel: 'answer_clarification',
      createdAt: cl.createdAt || new Date().toISOString(),
      priority: 'normal',
      terms_digest: digest,
      metadata: { ...metadata, terms_digest: digest },
    });
    countsBySource.clarification = (countsBySource.clarification ?? 0) + 1;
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
