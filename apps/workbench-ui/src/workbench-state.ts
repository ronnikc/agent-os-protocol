// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Workbench thread / publication view state (no DOM or React dependencies, so the Panel suites
 * drive it against responses from a real Panel):
 * - `describePermissionMode` shows the mode the SERVER returned for the selected thread, and a
 *   neutral, explicitly labelled state for the shared workspace, a thread not loaded yet, or a
 *   mode this UI does not know. It never assumes a default.
 * - `describeWorkspace` states whether a thread has its own worktree and branch or edits the shared
 *   project directory (which owns no branch), with the real path.
 * - `restorePublication` turns a recoverable operation from `GET .../publications` back into the
 *   review pane's plan, selection and approved terms, and says whether to resume it, ask for a fresh
 *   approval over the same terms, or stage again.
 */

import type {
  PermissionModeId,
  PublishOperationRecord,
  RecoverablePublication,
  WorkbenchThreadSummary,
  WorkspaceInfo,
} from './api.js';

export const ACTIVE_WORKSPACE_ID = 'active-workspace';

export const PERMISSION_MODES: ReadonlyArray<{ id: PermissionModeId; label: string; hint: string }> = [
  { id: 'supervised', label: 'Supervised', hint: 'Asks before edits and commands' },
  { id: 'auto-accept-edits', label: 'Auto-Edits', hint: 'Applies worktree edits; asks before shell commands and PRs' },
  { id: 'policy-auto', label: 'Policy-Auto', hint: 'Runs policy-allowed edits and checks; publishing needs a receipt' },
  { id: 'full-access', label: 'Full Access', hint: 'Worktree autonomy; publishing still needs a DecisionReceipt' },
];

export type PermissionDisplay =
  | { state: 'known'; modeId: PermissionModeId; label: string; hint: string }
  | { state: 'neutral'; reason: 'shared-workspace' | 'not-loaded' | 'unknown-mode'; label: string; hint: string };

export function describePermissionMode(
  threadId: string,
  thread: Pick<WorkbenchThreadSummary, 'permissionMode'> | null | undefined,
): PermissionDisplay {
  if (threadId === ACTIVE_WORKSPACE_ID) {
    return {
      state: 'neutral',
      reason: 'shared-workspace',
      label: 'No thread mode',
      hint: 'The shared workspace is not a thread, so no thread permission mode applies. Select or create a thread.',
    };
  }
  if (!thread) {
    return { state: 'neutral', reason: 'not-loaded', label: 'Mode unknown', hint: 'The server has not returned this thread yet.' };
  }
  const meta = PERMISSION_MODES.find((m) => m.id === thread.permissionMode);
  if (!meta) {
    return {
      state: 'neutral',
      reason: 'unknown-mode',
      label: 'Mode unknown',
      hint: `The server reported a permission mode this Workbench does not recognise (${String(thread.permissionMode).slice(0, 40)}).`,
    };
  }
  return { state: 'known', modeId: meta.id, label: meta.label, hint: meta.hint };
}

export interface WorkspaceDisplay {
  kind: 'dedicated' | 'shared';
  kindLabel: string;
  path: string | null;
  /** What branch applies. Shared targets never claim a branch of their own. */
  branchLabel: string;
  /** Dedicated worktree missing on disk: show recovery instead of a review. */
  missing: boolean;
}

export function describeWorkspace(
  threadId: string,
  thread: WorkbenchThreadSummary | null | undefined,
  workspace: WorkspaceInfo | null | undefined,
): WorkspaceDisplay {
  const checkout = workspace?.branch
    ? `project checkout: ${workspace.branch}`
    : workspace && !workspace.isGitRepo
      ? 'not a Git repository'
      : 'project checkout unknown';
  if (threadId === ACTIVE_WORKSPACE_ID || !thread) {
    return {
      kind: 'shared',
      kindLabel: 'Shared workspace',
      path: workspace?.workspaceDir ?? null,
      branchLabel: checkout,
      missing: false,
    };
  }
  if (thread.workspaceMode === 'shared') {
    return {
      kind: 'shared',
      kindLabel: 'Shared project directory',
      path: thread.projectDir,
      branchLabel: `no branch of its own · ${checkout}`,
      missing: thread.worktreeAvailable === false,
    };
  }
  return {
    kind: 'dedicated',
    kindLabel: 'Dedicated worktree',
    path: thread.worktreePath,
    branchLabel: thread.branch ?? 'branch unknown',
    missing: thread.worktreeAvailable === false,
  };
}

/** Selector text: the title plus where the thread's edits really live. */
export function threadOptionLabel(thread: WorkbenchThreadSummary): string {
  return thread.workspaceMode === 'shared'
    ? `${thread.title} · shared workspace`
    : `${thread.title} · ${thread.branch ?? 'worktree'}`;
}

/** One practical next step for the header. */
export function nextAction(input: {
  threadId: string;
  thread: WorkbenchThreadSummary | null | undefined;
  threadCount: number;
  recoverable: number;
}): string {
  if (input.recoverable > 0) return 'Resume the interrupted publication below.';
  if (input.threadId === ACTIVE_WORKSPACE_ID) {
    return input.threadCount === 0
      ? 'Create a thread to give an agent its own worktree and branch.'
      : 'Select a thread, or review the shared workspace below.';
  }
  if (!input.thread) return 'Refresh to load this thread from the Panel.';
  if (input.thread.workspaceMode === 'dedicated' && input.thread.worktreeAvailable === false) {
    return 'Recreate the worktree, or switch this thread to the shared project directory.';
  }
  return 'Review the changes below and stage the hunks to publish.';
}

/**
 * Deterministic operation id for one plan + one set of approved terms, so a retry after a lost
 * response reuses the same operation (and the same publication branch) instead of starting another.
 */
export function deriveOperationId(planId: string, termsDigest: string): string {
  const plan = planId.replace(/^plan_/, '').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 40);
  return `op-${plan}-${termsDigest.replace(/[^0-9a-f]/gi, '').slice(0, 16)}`;
}

export type RecoveryAction = 'resume' | 'approve-again' | 'restage';

export interface RestoredPublication {
  operationId: string;
  stage: string;
  publishBranch: string;
  action: RecoveryAction;
  reason: string | null;
  abandonable: boolean;
  /** Present when the original plan is still on file. */
  plan: NonNullable<RecoverablePublication['plan']> | null;
  hunkIds: string[];
  untrackedPaths: string[];
  terms: NonNullable<RecoverablePublication['publishTerms']> | null;
  termsDigest: string;
}

export function restorePublication(rec: RecoverablePublication): RestoredPublication {
  // `approval`: the same terms need a new signature. `drift`: the server rebuilt the terms of this
  // same operation (same plan and branch) and they need approving. Never a new operation id.
  const action: RecoveryAction = rec.resumable
    ? 'resume'
    : (rec.blocker === 'approval' || rec.blocker === 'drift') && rec.publishTerms
      ? 'approve-again'
      : 'restage';
  return {
    operationId: rec.operation.operationId,
    stage: rec.operation.stage,
    publishBranch: rec.operation.publishBranch,
    action,
    reason: rec.blockedReason,
    abandonable: rec.abandonable,
    plan: rec.plan,
    hunkIds: rec.plan ? [...rec.plan.hunkIds] : [],
    untrackedPaths: rec.plan ? [...rec.plan.untrackedPaths] : [],
    terms: rec.publishTerms,
    termsDigest: rec.termsDigest,
  };
}

/** Newest recoverable publication first (the server already sorts; this keeps the UI deterministic). */
export function pickRecoverablePublication(list: readonly RecoverablePublication[]): RecoverablePublication | null {
  if (list.length === 0) return null;
  return [...list].sort((a, b) => String(b.operation.updatedAt).localeCompare(String(a.operation.updatedAt)))[0];
}

/**
 * The review pane locks hunk selection only while an unsettled publication is restored. A pushed
 * publication waiting for a manual PR is settled, never restored, and so never locks anything.
 */
export function selectionLockedBy(recovery: RestoredPublication | null): boolean {
  return recovery !== null;
}

export interface ManualPrDisplay {
  operationId: string;
  headline: string;
  publishBranch: string;
  destination: string;
  target: string;
  compareUrl: string | null;
  instruction: string;
}

/** A settled publication whose branch is pushed but whose PR the operator opens by hand. */
export function describeManualPr(op: Pick<PublishOperationRecord, 'operationId' | 'publishBranch' | 'destination' | 'baseBranch' | 'compareUrl'>): ManualPrDisplay {
  const target = `${op.destination}/${op.baseBranch}`;
  return {
    operationId: op.operationId,
    headline: 'Pushed; open the PR manually',
    publishBranch: op.publishBranch,
    destination: op.destination,
    target,
    compareUrl: op.compareUrl ?? null,
    instruction: op.compareUrl
      ? `No PR provider serves this remote. Open the PR from ${op.publishBranch} into ${target} with the compare link.`
      : `No PR provider serves this remote. Open a PR from ${op.publishBranch} into ${target} on your Git host.`,
  };
}

/** Map a resume failure code to the next step the UI offers. */
export function recoveryActionForError(code: string | undefined): RecoveryAction | null {
  if (code === 'PUBLICATION_APPROVAL_REQUIRED' || code === 'PUBLICATION_TERMS_DRIFT') return 'approve-again';
  if (code === 'PUBLICATION_PLAN_MISSING' || code === 'SELECTION_DRIFT_DETECTED') return 'restage';
  return null;
}

/** Phase 42 C14: Maximum inline attachment size for targeted lobby messages (512 KB). */
export const MAX_MESSAGE_ATTACHMENT_BYTES = 512 * 1024;

export interface ScopedMessageAttachment {
  name: string;
  sizeBytes: number;
  mimeType: string;
  scopeKey: string;
  previewText: string;
}

export function buildMessageScopeKey(lobbyId: string | undefined | null, roomId: string): string {
  const lobby = String(lobbyId || 'local').trim() || 'local';
  const room = String(roomId || 'general').trim() || 'general';
  return `${lobby}/${room}`;
}

export function stageScopedAttachment(input: {
  name: string;
  sizeBytes: number;
  mimeType?: string;
  lobbyId?: string | null;
  roomId: string;
  previewText?: string;
}): ScopedMessageAttachment {
  const cleanName = String(input.name || '').trim();
  if (!cleanName) throw new Error('ATTACHMENT_NAME_REQUIRED: Select a file with a valid filename.');
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0) {
    throw new Error('ATTACHMENT_SIZE_INVALID: Attachment size is invalid.');
  }
  if (input.sizeBytes > MAX_MESSAGE_ATTACHMENT_BYTES) {
    throw new Error(
      `ATTACHMENT_TOO_LARGE: "${cleanName}" exceeds the ${Math.round(MAX_MESSAGE_ATTACHMENT_BYTES / 1024)} KB limit.`,
    );
  }
  return {
    name: cleanName.slice(0, 160),
    sizeBytes: Math.floor(input.sizeBytes),
    mimeType: String(input.mimeType || 'application/octet-stream').slice(0, 96),
    scopeKey: buildMessageScopeKey(input.lobbyId, input.roomId),
    previewText: String(input.previewText || '').slice(0, 240),
  };
}

/**
 * Phase 42 C14: Switching organizations/lobbies or rooms MUST never carry a staged attachment forward.
 */
export function reconcileScopedAttachment(
  staged: ScopedMessageAttachment | null,
  currentScopeKey: string,
): ScopedMessageAttachment | null {
  if (!staged) return null;
  return staged.scopeKey === currentScopeKey ? staged : null;
}

export async function readRoomFile(file: File, lobbyId: string, roomId: string) {
  const staged = stageScopedAttachment({ name: file.name, sizeBytes: file.size, mimeType: file.type, lobbyId, roomId });
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== staged.sizeBytes) throw new Error('File changed while reading. Select it again.');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  const previewText = file.type.startsWith('text/') || /\.(md|txt|json|csv|log|ts|js)$/i.test(file.name)
    ? new TextDecoder().decode(bytes.subarray(0, 240)).replace(/\s+/g, ' ').trim()
    : '';
  return { ...staged, previewText, base64: btoa(binary), clientId: 'file-' + crypto.randomUUID() };
}
