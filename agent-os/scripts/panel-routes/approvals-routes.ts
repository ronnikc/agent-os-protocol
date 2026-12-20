// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Human-in-the-Loop Approvals Inbox & Verifiable Decision Receipts HTTP Routes.
 */

import {
  buildUnifiedApprovalsInbox,
  computeUnifiedApprovalTermsDigest,
  type DecisionOutcome,
  type DecisionReceipt,
  type LobbyRequest,
  type UnifiedApprovalsInput,
  type UnifiedApprovalSource,
  type WorkspaceFinOpsGuard,
} from '@agent-os-protocol/protocol-core';
import {
  resolveRequestDecisionWithHook,
  verifySignedExecutionGate,
  type LobbyCoordinator,
  type LobbyStore,
  type RequestDecisionHook,
  type UnifiedDecisionReceiptStore,
} from '@agent-os/lobby-server';
import { assertNotVoiceSigned } from '@agent-os/adapters';
import type { CheckpointAction, LoopRunStore } from '@agent-os/loop';
import type { SelfLearningEngine } from '@agent-os/memory';
import type { PanelRouteContext, RecordLocalRequestDecisionFn } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface ApprovalsRouteDeps {
  localLobbyId: string;
  localLobbyStore: LobbyStore;
  coordinator: LobbyCoordinator;
  workspaceFinOpsGuard: WorkspaceFinOpsGuard;
  getDurableLoopStore: () => LoopRunStore;
  getLearningEngine: () => SelfLearningEngine;
  unifiedReceiptStore: UnifiedDecisionReceiptStore;
  localRequestDecisionHook?: RequestDecisionHook;
  recordLocalRequestDecision: RecordLocalRequestDecisionFn;
  /**
   * Human-operator factor (Sprint 37.4.0 fix wave): a unified approval decision is owner consent, so it
   * needs the paired operator session; absent → decisions fail closed (403).
   */
  /** Optional source of deduplicated `v5.5.0` Job Trial delegation exceptions. */
  getJobTrialExceptions?: () => NonNullable<UnifiedApprovalsInput['jobTrialExceptions']>;
  /** Optional resolver invoked when the paired operator decides a `job_trial` exception. */
  resolveJobTrialException?: (sourceId: string, decision: DecisionOutcome, notes: string) => boolean;
  operator?: OperatorRequestCheck;
}

export async function handleApprovalsRoutes(
  ctx: PanelRouteContext,
  deps: ApprovalsRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  const {
    localLobbyId,
    localLobbyStore,
    coordinator,
    workspaceFinOpsGuard,
    getDurableLoopStore,
    getLearningEngine,
    unifiedReceiptStore,
    localRequestDecisionHook,
    recordLocalRequestDecision,
  } = deps;

  if (path === '/api/approvals/unified' && method === 'GET') {
    const finopsSummary = workspaceFinOpsGuard.getSummary();
    const finopsAlerts: Array<{ id: string; title: string; summary: string; createdAt?: string }> = [];
    if (
      finopsSummary.policy.dailyBudgetUsd > 0 &&
      finopsSummary.dailySpentUsd >= finopsSummary.policy.dailyBudgetUsd * 0.85
    ) {
      finopsAlerts.push({
        id: 'daily-budget-warning',
        title: 'Daily Cloud Budget Alert',
        summary: `Daily spend $${finopsSummary.dailySpentUsd.toFixed(2)} / $${finopsSummary.policy.dailyBudgetUsd.toFixed(2)}`,
      });
    }
    const inbox = buildUnifiedApprovalsInbox({
      lobbyRequests: await localLobbyStore.listLobbyRequests(localLobbyId),
      loopRuns: getDurableLoopStore().listRuns(50),
      skillProposals: getLearningEngine().listProposals('pending_review'),
      handoffs: coordinator.handoffs.list(),
      finopsAlerts,
      jobTrialExceptions: deps.getJobTrialExceptions?.(),
    });
    sendJson(res, { ok: true, ...inbox }, 200, req);
    return true;
  }

  if (path === '/api/approvals/unified/receipts' && method === 'GET') {
    const src = url.searchParams.get('source') as UnifiedApprovalSource | null;
    sendJson(res, { ok: true, receipts: unifiedReceiptStore.list(src || undefined) }, 200, req);
    return true;
  }

  const rcptMatch = matchRoute('/api/approvals/unified/receipts/:id', path);
  if (rcptMatch && method === 'GET') {
    const id = decodeURIComponent(rcptMatch.id);
    const found = unifiedReceiptStore.get(id) ?? unifiedReceiptStore.get(`lobby:${id}`);
    if (!found) {
      sendJson(res, { error: 'Approval receipt not found.' }, 404, req);
      return true;
    }
    sendJson(res, { ok: true, receipt: found }, 200, req);
    return true;
  }

  if (path === '/api/approvals/unified/decide' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin approval decisions are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    if (body.__invalid_json === true) {
      sendJson(res, { error: 'Request body is not valid JSON.', code: 'APPROVAL_INVALID_JSON' }, 400, req);
      return true;
    }
    if (body.__body_too_large === true) {
      sendJson(res, { error: 'Request body is too large.', code: 'APPROVAL_BODY_TOO_LARGE' }, 413, req);
      return true;
    }
    const voiceGuard = assertNotVoiceSigned({
      body,
      headers: req.headers,
      actionDescription: 'unified approval decision commit',
    });
    if (!voiceGuard.allowed) {
      sendJson(res, { ok: false, code: voiceGuard.code, error: voiceGuard.error }, voiceGuard.status, req);
      return true;
    }
    // Voice can never sign (checked first, whoever asks); beyond that,
    // loopback is not the owner: an agent must never approve (or reject) a request itself.
    if (refuseWithoutOperator(ctx, deps.operator, 'An approval decision')) return true;
    const source = String(body.source || '') as UnifiedApprovalSource;
    const sourceId = String(body.sourceId || '');
    const decision = String(body.decision || '');
    if (!source || !sourceId || !decision) {
      sendJson(res, { error: 'source, sourceId, and decision are required.' }, 400, req);
      return true;
    }
    const normalizedDecision: DecisionOutcome =
      decision === 'approved' ? 'approved' : decision === 'deferred' ? 'deferred' : 'rejected';
    const decidedBy = typeof body.decided_by === 'string' && body.decided_by.trim() ? body.decided_by.trim() : 'panel';
    const decisionNotes = typeof body.notes === 'string' ? body.notes : '';
    const expectedTermsDigest = typeof body.expected_terms_digest === 'string' ? body.expected_terms_digest : undefined;
    const clientReceipt = body.decision_receipt as DecisionReceipt | undefined;

    if (source === 'lobby') {
      const outcome = await recordLocalRequestDecision({
        requestId: sourceId,
        decision: normalizedDecision,
        decidedBy,
        decisionNotes,
        expectedTermsDigest,
        clientReceipt,
      });
      if (!outcome.ok) {
        sendJson(
          res,
          {
            error: outcome.error,
            ...(outcome.terms_digest ? { terms_digest: outcome.terms_digest } : {}),
          },
          outcome.status,
          req,
        );
        return true;
      }
      sendJson(res, { ok: true, request: outcome.request, decision_receipt: outcome.request.decision_receipt ?? null }, 200, req);
      return true;
    }

    const evaluateNonLobbyGate = async (subject: {
      title: string;
      summary: string;
      agent: string;
      actionLabel?: string;
      metadata?: Record<string, unknown>;
    }) => {
      const digest = computeUnifiedApprovalTermsDigest({
        source,
        sourceId,
        title: subject.title,
        summary: subject.summary,
        agent: subject.agent,
        actionLabel: subject.actionLabel,
        mandate_ref: typeof body.mandate_ref === 'string' ? body.mandate_ref : undefined,
        metadata: subject.metadata,
      });
      const syntheticReq: LobbyRequest = {
        request_id: `${source}:${sourceId}`,
        agent_id: subject.agent,
        agent_display_name: subject.agent,
        category: 'general',
        title: subject.title,
        description: subject.summary,
        status: 'pending',
        ...(typeof body.mandate_ref === 'string' && body.mandate_ref.trim() ? { mandate_ref: body.mandate_ref.trim() } : {}),
        terms: {
          source,
          sourceId,
          summary: subject.summary,
          agent: subject.agent,
          ...(subject.actionLabel ? { actionLabel: subject.actionLabel } : {}),
          ...(subject.metadata ? { metadata: subject.metadata } : {}),
        },
        terms_digest: digest,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      return resolveRequestDecisionWithHook({
        lobbyId: localLobbyId,
        request: syntheticReq,
        decision: normalizedDecision,
        decidedBy,
        decisionNotes,
        expectedTermsDigest,
        clientReceipt,
        hook: localRequestDecisionHook,
      });
    };

    if (source === 'loop') {
      const action = (typeof body.actionLabel === 'string' && body.actionLabel ? body.actionLabel : 'commit') as CheckpointAction;
      const run = getDurableLoopStore().listRuns(50).find((r) => r.runId === sourceId);
      const gate = await evaluateNonLobbyGate({
        title: `Loop Checkpoint: ${action}`,
        summary: run?.spec?.goal || `Durable loop ${sourceId} awaiting ${action} approval.`,
        agent: 'loop-driver',
        actionLabel: action,
        metadata: { pendingAction: action },
      });
      if (!gate.ok) {
        sendJson(res, { error: gate.error, ...(gate.terms_digest ? { terms_digest: gate.terms_digest } : {}) }, gate.status, req);
        return true;
      }
      if (decision === 'approved') {
        const signedCheck = verifySignedExecutionGate({
          actionKind: 'loop_checkpoint',
          sourceId,
          expectedTermsDigest: gate.terms_digest,
          receipt: gate.decision_receipt ?? clientReceipt,
        });
        if (!signedCheck.ok) {
          sendJson(res, { error: signedCheck.error, terms_digest: signedCheck.expected_terms_digest }, signedCheck.status, req);
          return true;
        }
      }
      const receiptRecord = unifiedReceiptStore.record({
        id: `loop:${sourceId}`,
        source: 'loop',
        sourceId,
        decision: normalizedDecision,
        decided_by: gate.patch.decided_by || decidedBy,
        decided_at: gate.patch.decided_at || new Date().toISOString(),
        terms_digest: gate.terms_digest,
        ...(gate.mandate_ref ? { mandate_ref: gate.mandate_ref } : {}),
        ...(gate.decision_receipt ? { decision_receipt: gate.decision_receipt } : {}),
      });
      if (decision === 'approved') {
        const updated = getDurableLoopStore().grantCheckpointApproval(sourceId, action);
        sendJson(
          res,
          updated ? { ok: true, run: updated, decision_receipt: receiptRecord.decision_receipt ?? null } : { error: 'Loop run not found.' },
          updated ? 200 : 404,
          req,
        );
        return true;
      }
      sendJson(res, { ok: true, rejected: true, decision_receipt: receiptRecord.decision_receipt ?? null }, 200, req);
      return true;
    }

    if (source === 'skill') {
      const proposal = getLearningEngine().listProposals('pending_review').find((p) => p.id === sourceId);
      const slug = proposal?.targetSkillSlug || sourceId;
      const gate = await evaluateNonLobbyGate({
        title: `Skill Proposal: ${slug}`,
        summary: proposal?.rationale || proposal?.proposedRuleMarkdown || 'Self-learning skill refinement awaiting review.',
        agent: 'self-learning',
        metadata: {
          skillSlug: slug,
          ...(proposal?.proposedRuleMarkdown ? { proposedRule: proposal.proposedRuleMarkdown } : {}),
        },
      });
      if (!gate.ok) {
        sendJson(res, { error: gate.error, ...(gate.terms_digest ? { terms_digest: gate.terms_digest } : {}) }, gate.status, req);
        return true;
      }
      const mapped = decision === 'approved' ? 'approved' : 'dismissed';
      const updated = getLearningEngine().decideProposal(sourceId, mapped);
      if (!updated) {
        sendJson(res, { error: 'Proposal not found.' }, 404, req);
        return true;
      }
      const receiptRecord = unifiedReceiptStore.record({
        id: `skill:${sourceId}`,
        source: 'skill',
        sourceId,
        decision: normalizedDecision,
        decided_by: gate.patch.decided_by || decidedBy,
        decided_at: gate.patch.decided_at || new Date().toISOString(),
        terms_digest: gate.terms_digest,
        ...(gate.mandate_ref ? { mandate_ref: gate.mandate_ref } : {}),
        ...(gate.decision_receipt ? { decision_receipt: gate.decision_receipt } : {}),
      });
      sendJson(res, { ok: true, proposal: updated, decision_receipt: receiptRecord.decision_receipt ?? null }, 200, req);
      return true;
    }

    if (source === 'handoff') {
      const handoff = coordinator.handoffs.list().find((h) => h.id === sourceId);
      const gate = await evaluateNonLobbyGate({
        title: handoff ? `Handoff Review: ${handoff.fromAgent} → ${handoff.toAgent}` : `Handoff Review: ${sourceId}`,
        summary: handoff?.summary || `Maker-Checker handoff for task ${handoff?.taskId || sourceId}.`,
        agent: handoff?.fromAgent || 'agent',
        metadata: { taskId: handoff?.taskId, toAgent: handoff?.toAgent },
      });
      if (!gate.ok) {
        sendJson(res, { error: gate.error, ...(gate.terms_digest ? { terms_digest: gate.terms_digest } : {}) }, gate.status, req);
        return true;
      }
      const reviewed = coordinator.handoffs.recordReview(sourceId, {
        reviewer: decidedBy === 'panel' ? 'panel-reviewer' : decidedBy,
        approved: decision === 'approved',
        notes: decisionNotes || 'Decided from Unified Approvals Inbox',
      });
      if (!reviewed.ok) {
        sendJson(res, { error: reviewed.error }, reviewed.status ?? 400, req);
        return true;
      }
      const receiptRecord = unifiedReceiptStore.record({
        id: `handoff:${sourceId}`,
        source: 'handoff',
        sourceId,
        decision: normalizedDecision,
        decided_by: gate.patch.decided_by || decidedBy,
        decided_at: gate.patch.decided_at || new Date().toISOString(),
        terms_digest: gate.terms_digest,
        ...(gate.mandate_ref ? { mandate_ref: gate.mandate_ref } : {}),
        ...(gate.decision_receipt ? { decision_receipt: gate.decision_receipt } : {}),
      });
      sendJson(res, { ok: true, handoff: reviewed.handoff, decision_receipt: receiptRecord.decision_receipt ?? null }, 200, req);
      return true;
    }

    if (source === 'sandbox' || source === 'finops') {
      const gate = await evaluateNonLobbyGate({
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : `${source}:${sourceId}`,
        summary: typeof body.summary === 'string' ? body.summary : decisionNotes,
        agent: source === 'sandbox' ? 'sandbox' : 'finops-guard',
        metadata: body.metadata && typeof body.metadata === 'object' ? (body.metadata as Record<string, unknown>) : undefined,
      });
      if (!gate.ok) {
        sendJson(res, { error: gate.error, ...(gate.terms_digest ? { terms_digest: gate.terms_digest } : {}) }, gate.status, req);
        return true;
      }
      if (source === 'sandbox' && decision === 'approved') {
        const signedCheck = verifySignedExecutionGate({
          actionKind: 'sandbox_apply',
          sourceId,
          expectedTermsDigest: gate.terms_digest,
          receipt: gate.decision_receipt ?? clientReceipt,
        });
        if (!signedCheck.ok) {
          sendJson(res, { error: signedCheck.error, terms_digest: signedCheck.expected_terms_digest }, signedCheck.status, req);
          return true;
        }
      }
      const receiptRecord = unifiedReceiptStore.record({
        id: `${source}:${sourceId}`,
        source,
        sourceId,
        decision: normalizedDecision,
        decided_by: gate.patch.decided_by || decidedBy,
        decided_at: gate.patch.decided_at || new Date().toISOString(),
        terms_digest: gate.terms_digest,
        ...(gate.mandate_ref ? { mandate_ref: gate.mandate_ref } : {}),
        ...(gate.decision_receipt ? { decision_receipt: gate.decision_receipt } : {}),
      });
      sendJson(res, { ok: true, source, sourceId, decision: normalizedDecision, decision_receipt: receiptRecord.decision_receipt ?? null }, 200, req);
      return true;
    }

    if (source === 'job_trial') {
      const existing = deps.getJobTrialExceptions?.().find(
        (ex) => `${ex.delegationId}:${ex.occurrenceKey}` === sourceId,
      );
      const title = existing?.title || `Job Trial Exception: ${sourceId}`;
      const summary = existing
        ? `${existing.reason} | Next: ${existing.proposedNextStep}`.slice(0, 400)
        : decisionNotes || `Reviewed Job Trial exception ${sourceId}.`;
      const metadata = existing
        ? {
            delegationId: existing.delegationId,
            occurrenceKey: existing.occurrenceKey,
            trialId: existing.trialId,
            reason: existing.reason,
            actualOutputSummary: existing.actualOutputSummary,
            proposedNextStep: existing.proposedNextStep,
          }
        : undefined;
      const gate = await evaluateNonLobbyGate({
        title,
        summary,
        agent: 'job-trial-runner',
        actionLabel: 'review_exception',
        metadata,
      });
      if (!gate.ok) {
        sendJson(res, { error: gate.error, ...(gate.terms_digest ? { terms_digest: gate.terms_digest } : {}) }, gate.status, req);
        return true;
      }
      const resolved = deps.resolveJobTrialException?.(sourceId, normalizedDecision, decisionNotes) ?? false;
      if (!resolved) {
        sendJson(res, { error: 'Job Trial exception not found.' }, 404, req);
        return true;
      }
      const receiptRecord = unifiedReceiptStore.record({
        id: `job_trial:${sourceId}`,
        source: 'job_trial',
        sourceId,
        decision: normalizedDecision,
        decided_by: gate.patch.decided_by || decidedBy,
        decided_at: gate.patch.decided_at || new Date().toISOString(),
        terms_digest: gate.terms_digest,
        ...(gate.mandate_ref ? { mandate_ref: gate.mandate_ref } : {}),
        ...(gate.decision_receipt ? { decision_receipt: gate.decision_receipt } : {}),
      });
      sendJson(
        res,
        {
          ok: true,
          source: 'job_trial',
          sourceId,
          decision: normalizedDecision,
          decision_receipt: receiptRecord.decision_receipt ?? null,
        },
        200,
        req,
      );
      return true;
    }

    sendJson(res, { error: `Unsupported approval source: ${source}` }, 400, req);
    return true;
  }

  return false;
}
