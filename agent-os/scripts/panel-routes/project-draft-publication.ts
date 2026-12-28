// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  connectOperatorQueue, assertPathWithinWorktreeScope, computeDraftPrApprovalTermsDigest, computeWorktreeTreeSha256,
  DesktopProjectError, hasAuthoritativeTestVerification, type DecisionReceipt,
  type ProjectOutboxRecord,
} from '@agent-os-protocol/protocol-core';
import {
  materializeGitTreeToDirectory, type PublishOperationRecord, type SelectionPlan,
} from '../../../packages/relay/src/workbench-publisher.js';
import type { DesktopProjectRouteDeps } from './desktop-project-routes.js';
import { paused } from './desktop-execution.js';

type Unit = Omit<ProjectOutboxRecord, 'lease_token'>;

export async function projectTreeDigest(op: Unit, plan: SelectionPlan): Promise<string> {
  if (!op.worktree_path || !op.target_paths.length || plan.expectedHead !== op.repo_sha
      || !plan.filesAffected.length || plan.threadId !== op.child_thread_id) {
    throw new DesktopProjectError('REVISION_MISMATCH', 'Refresh the assignment and staging plan.', 409);
  }
  for (const path of plan.filesAffected) {
    try { assertPathWithinWorktreeScope(op.worktree_path, path, op.target_paths); }
    catch { throw new DesktopProjectError('PATH_SCOPE_DENIED', 'Select only assigned paths.', 403); }
  }
  const dir = mkdtempSync(join(tmpdir(), 'aos-draft-'));
  try {
    await materializeGitTreeToDirectory(op.worktree_path, plan.treeOid, dir);
    return computeWorktreeTreeSha256(dir).treeSha256;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

function finish(deps: DesktopProjectRouteDeps, ws: string, unit: Unit, op: PublishOperationRecord, files: string[]) {
  if (ws !== deps.getActiveWorkspaceDir() || !op.draft || !op.project || op.stage !== 'completed'
      || op.project.operationId !== unit.operation_id || op.project.assignmentRevision !== unit.assignment_revision
      || !op.prUrl || !op.prNumber || !op.commitSha || op.commitSha === unit.repo_sha || !unit.repo_sha
      || op.treeOid !== op.publishTerms?.treeOid || op.publishTerms.sourceHeadSha !== unit.repo_sha
      || op.project.reviewedSelectionDigest !== unit.reviewed_selection_digest) {
    throw new DesktopProjectError('PROJECT_PR_UNCONFIRMED', 'Reconcile the draft and pushed commit in Projects.', 409);
  }
  const { deliveryRecord } = deps.projectStore.completeDraftPrPublication(ws, unit.project_id, deps.threadManager, {
    operationId: unit.operation_id, expectedAssignmentRevision: unit.assignment_revision,
    publishOpId: op.operationId, receiptDigest: op.receiptDigest, prNumber: op.prNumber, prUrl: op.prUrl,
    baseSha: unit.repo_sha, prHeadSha: op.commitSha, selectedFiles: files,
  });
  if (unit.work_unit_id.startsWith('ghq-')) {
    const queue = connectOperatorQueue({ workspace: ws, projectId: unit.project_id });
    const a = queue?.engine.listAssignments().find(item => item.assignmentId === unit.work_unit_id);
    if (!queue || !a || op.prUrl !== `https://github.com/${queue.repository}/pull/${op.prNumber}` ||
        !queue.engine.recordDraftPrPublication({
          issueNumber: a.issueNumber, prNumber: op.prNumber, headSha: op.commitSha, prTitle: op.prTitle,
          prBody: [`Exact-tree PR published from Agent OS Workbench (${op.planId}).`, '',
            '- treeOid: `' + op.treeOid + '`', '- termsDigest: `' + op.termsDigest + '`',
            '- receiptDigest: `' + op.receiptDigest + '`'].join('\n'),
          baseBranch: op.baseBranch, isFork: false, headRepoFullName: queue.repository, baseRepoFullName: queue.repository,
          deliveryRecordDigest: createHash('sha256').update(JSON.stringify(deliveryRecord)).digest('hex'),
        }).ok) {
      throw new DesktopProjectError('PROJECT_PR_UNCONFIRMED', 'Reconcile the existing draft with the queue.', 409);
    }
  }
  return { ok: true, deliveryRecord };
}

export async function projectPublication(
  deps: DesktopProjectRouteDeps, ws: string, op: Unit, action: string, body: Record<string, unknown>,
) {
  const publisher = deps.publisher;
  if (!publisher || op.assignment_revision !== body.expected_assignment_revision
      || !op.worktree_path || op.execution_mode !== 'isolated_worktree'
      || Object.keys(body).some(k => !['expected_assignment_revision', 'plan_id', 'destination', 'base_branch',
        'commit_message', 'pr_title', 'decision_receipt', 'confirmed'].includes(k))) {
    throw new DesktopProjectError('REVISION_MISMATCH', 'Use a current Project selection and its signed approval.', 409);
  }
  const prior = op.workbench_publish_op_id ? publisher.getOperation(op.child_thread_id, op.workbench_publish_op_id) : null;
  const completed = () => {
    const deliveryRecord = deps.projectStore.getDeliveryRecord(ws, op.project_id, op.operation_id);
    if (!deliveryRecord) throw new DesktopProjectError('DELIVERY_RECORD_INVALID', 'Check the saved delivery record before continuing.', 409);
    return { ok: true, deliveryRecord };
  };
  if (op.delivery_record_id) return completed();
  const current = () => {
    const board = deps.projectStore.getProjectBoard(ws, op.project_id, deps.threadManager);
    const live = (board.outbox as Unit[]).find(item => item.operation_id === op.operation_id);
    if (ws !== deps.getActiveWorkspaceDir() || (deps.projectDraftRuntime && paused(deps.projectDraftRuntime.stateDir))
        || (board.project as {status: string}).status !== 'active'
        || !live || live.assignment_revision !== op.assignment_revision || live.status !== 'in_review'
        || live.reviewed_selection_digest !== op.reviewed_selection_digest || live.reviewer_agent_id !== op.reviewer_agent_id
        || live.worktree_path !== op.worktree_path || live.repo_sha !== op.repo_sha) {
      throw new DesktopProjectError('WORK_UNIT_FENCED', 'The active project, reviewer or assignment changed.', 409);
    }
    return live;
  };
  current();
  const planId = op.publish_plan_id || String(body.plan_id || '');
  const plan = await publisher.projectSelection(op.child_thread_id, planId, op.worktree_path);
  const digest = await projectTreeDigest(op, plan);
  if (action === 'preview-selection') {
    current();
    return { ok: true, reviewed_selection_digest: digest, files: plan.filesAffected,
      retestRequired: !hasAuthoritativeTestVerification(op.evidence, digest) || digest !== op.tested_tree_sha256 };
  }
  if (digest !== op.reviewed_selection_digest || !hasAuthoritativeTestVerification(op.evidence, digest)
      || op.evidence?.review_verdict !== 'approved') {
    throw new DesktopProjectError('SELECTION_RETEST_REQUIRED', 'Review and test the selected tree first.', 409);
  }
  const approved = prior?.publishTerms ?? (action === 'publish-draft-pr' ? plan.lastPreview : null);
  const destination = approved?.destination ?? String(body.destination ?? 'origin');
  const baseBranch = approved?.baseBranch ?? String(body.base_branch ?? 'main');
  const preview = await publisher.previewPrPublication({
    threadId: op.child_thread_id, planId, destination, baseBranch,
    commitMessage: approved?.commitMessage ?? String(body.commit_message ?? '').slice(0, 10000),
    prTitle: approved?.prTitle ?? String(body.pr_title ?? '').slice(0, 160),
  });
  if (preview.publishTerms.baseSha !== op.repo_sha || preview.publishTerms.baseBranch !== baseBranch
      || preview.publishTerms.destination !== destination) {
    throw new DesktopProjectError('REVISION_MISMATCH', 'Refresh the assignment against the selected base.', 409);
  }
  const targetRepo = await publisher.projectDestination(plan, destination, baseBranch);
  if (op.work_unit_id.startsWith('ghq-')) {
    try {
      const queue = connectOperatorQueue({ workspace: ws, projectId: op.project_id });
      if (!queue) throw new Error('Disconnected');
      await queue.requireCurrent(op.work_unit_id, targetRepo, baseBranch);
    } catch {
      throw new DesktopProjectError('REVISION_MISMATCH', 'Queue scope, issue or publication target changed.', 409);
    }
  }
  const binding = {
    projectId: op.project_id, operationId: op.operation_id, assignmentRevision: op.assignment_revision,
    reviewedSelectionDigest: digest, targetRepo, targetBaseBranch: baseBranch,
    lobbyId: op.lobby_id, workerId: op.assignee_agent_id,
  };
  const termsDigest = computeDraftPrApprovalTermsDigest({ ...binding, workbenchTermsDigest: preview.termsDigest });
  if (action === 'preview-draft-pr') {
    return { ...preview, termsDigest, publishTerms: { ...preview.publishTerms, ...binding, action: 'publish_draft_pr',
      request_id: 'draft_pr_' + op.operation_id, lobby_id: op.lobby_id, agent_id: op.assignee_agent_id,
      workbenchTermsDigest: preview.termsDigest, draft: true } };
  }
  const receipt = (body.decision_receipt ?? prior?.decisionReceipt) as DecisionReceipt | undefined;
  if (body.confirmed !== true || !receipt || receipt.payload?.terms_digest !== termsDigest || !approved) {
    throw new DesktopProjectError('INVALID_DECISION_RECEIPT', 'Confirm the exact preview with a signed receipt.', 403);
  }
  current();
  const intent = deps.projectStore.beginDraftPrPublishIntent(ws, op.project_id, {
    operationId: op.operation_id, expectedAssignmentRevision: op.assignment_revision,
    targetRepo, targetBaseBranch: baseBranch, workbenchTermsDigest: preview.termsDigest, planId,
    receipt, trustedPublicKeysPem: deps.getTrustedSignerKeys?.() ?? [],
  });
  if (intent.alreadyPublished) return completed();
  const result = await publisher.publishSelectedTreeAsPr({
    ...preview.publishTerms, operationId: intent.publishOpId, project: binding, draft: true, decisionReceipt: receipt,
    assertCurrent() {
      const live = current();
      if (!live.reconciliation_required || live.publish_plan_id !== planId || live.publish_terms_digest !== termsDigest
          || live.publish_receipt_digest !== receipt.payload_digest || live.workbench_publish_op_id !== intent.publishOpId) {
        throw new DesktopProjectError('PUBLISH_INTENT_MISMATCH', 'Approved operation changed.', 409);
      }
    },
  });
  const existing = deps.projectStore.getDeliveryRecord(ws, op.project_id, op.operation_id);
  return existing ? { ok: true, deliveryRecord: existing } : finish(deps, ws, op, result, plan.filesAffected);
}

/** On startup only match existing remote drafts. Never push or create a PR in the background. */
export async function reconcileDesktopDrafts(deps: DesktopProjectRouteDeps): Promise<number> {
  const ws = deps.getActiveWorkspaceDir();
  if (!deps.publisher) return 0;
  let linked = 0;
  let cursor: number | null = 0;
  do {
    const page = deps.projectStore.listProjects(ws, { status: 'active', cursor, limit: 100 });
    cursor = page.nextCursor;
    for (const project of page.projects) {
      const board = deps.projectStore.getProjectBoard(ws, project.project_id, deps.threadManager);
      for (const unit of board.outbox as Unit[]) {
        if (ws !== deps.getActiveWorkspaceDir()) return linked;
        if (!unit.reconciliation_required || !unit.workbench_publish_op_id || !unit.publish_plan_id || unit.delivery_record_id) continue;
        try {
          const match = await deps.publisher.recoverProjectDraft(unit.child_thread_id, unit.workbench_publish_op_id,
            unit.publish_plan_id, unit.publish_terms_digest, unit.publish_receipt_digest);
          if (match) {
            finish(deps, ws, unit, match.operation, match.files);
            linked++;
          }
        } catch {
          deps.onEvent?.('project_draft_reconciliation_pending', { operationId: unit.operation_id });
        }
      }
    }
  } while (cursor !== null);
  return linked;
}
