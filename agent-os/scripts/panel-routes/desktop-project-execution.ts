// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createHash } from 'node:crypto';
import {
  DesktopProjectError,
  assertNoSecretMaterial,
  redactOutboxForBoard,
  type DesktopProjectStore,
  type ThreadWorkbenchManager,
} from '@agent-os-protocol/protocol-core';
import { binding, executeDesktop, isRunning, paused, type DesktopExecution } from './desktop-execution.js';

export interface ProjectDraftRuntime {
  stateDir: string;
  execution: DesktopExecution;
}

/** Use the same agent, SRE gate and pinned local runner as My Agents. No CLI or cloud fallback. */
export async function startProjectDraft(input: {
  workspaceDir: string;
  projectId: string;
  operationId: string;
  expectedRevision: number;
  runtime: ProjectDraftRuntime;
  store: DesktopProjectStore;
  manager: ThreadWorkbenchManager;
  getWorkspace: () => string;
  onPromoted?: (ids: string[]) => Promise<void>;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}) {
  const { workspaceDir, projectId, operationId, expectedRevision, runtime, store, manager } = input;
  const { stateDir, execution } = runtime;
  if (paused(stateDir)) throw new DesktopProjectError('DESKTOP_PAUSED', 'Resume Desktop before running a local draft.', 409);
  const { op, runId, revision, prompt } = store.claimLocalDraft(
    workspaceDir, projectId, operationId, expectedRevision, manager, (agentId) => {
      const bound = binding(stateDir, agentId, execution);
      if (!bound) {
        throw new DesktopProjectError('LOCAL_AGENT_UNAVAILABLE', 'Choose an agent in My Agents with a verified local model.', 409);
      }
      const model = bound.grpo?.modelRef || bound.grpo?.baseModelId || bound.local?.modelId || bound.generation;
      if (!model) throw new DesktopProjectError('LOCAL_MODEL_UNAVAILABLE', 'Bind a local model before starting a draft.', 409);
      return { model, revision: bound.revision };
    },
  );
  const finish = (result?: { content: string; source: string }) => {
    const content = result?.content;
    if (content) {
      if (input.getWorkspace() !== workspaceDir || paused(stateDir) || content.length > 128_000) {
        throw new DesktopProjectError('LOCAL_DRAFT_INVALIDATED', 'Local draft no longer valid.', 409);
      }
      assertNoSecretMaterial(content, 'local_project_draft');
    }
    const report = store.reportOutboxResult(workspaceDir, projectId, manager, {
      operationId, expectedAssignmentRevision: op.assignment_revision, leaseToken: op.lease_token,
      actorAgentId: op.assignee_agent_id, resultId: runId, localDraft: { runId, content },
      status: content ? 'in_review' : 'failed',
      summary: content
        ? (op.requires_worktree ? 'Code proposal ready in the child thread. No files changed or tests run.' : 'Local draft ready for review in the child thread.')
        : 'Local draft unavailable or interrupted. Check the agent and pinned context before retrying.',
      outputDigest: content ? createHash('sha256').update(content).digest('hex') : undefined,
    });
    if (report.promotedOperationIds.length) {
      void input.onPromoted?.(report.promotedOperationIds).catch(() => {
        input.onEvent?.('project_worktree_setup_failed', { projectId, operationId });
      });
    }
    input.onEvent?.('project_draft_finished', { projectId, operationId, status: report.outbox.status });
  };
  const run = executeDesktop(stateDir, execution, runId, op.assignee_agent_id, revision, prompt, false);
  if (!isRunning(stateDir, runId)) {
    // An immediate refusal (including an SRE pause) must not be reported to the UI as a started run.
    await run.catch(() => undefined);
    finish();
    throw new DesktopProjectError('LOCAL_RUN_REFUSED', 'Check Desktop health, the assigned agent and local model before retrying.', 409);
  }
  void run.then((result) => finish(result)).catch(() => {
    // Cancel, pause, reassignment and project closure may already have fenced this run.
    try { finish(); } catch (err) {
      if (!(err instanceof DesktopProjectError && err.code === 'WORK_UNIT_FENCED')) {
        input.onEvent?.('project_draft_save_failed', { projectId, operationId });
      }
    }
  });
  return redactOutboxForBoard(op);
}
