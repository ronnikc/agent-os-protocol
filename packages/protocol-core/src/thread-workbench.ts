// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 34 / AO-34A — T3-Inspired Thread Workbench, Parallel Multi-Model Compare,
 * Unified Live Diff-to-PR, and 4 Governance-Bounded Permission Modes.
 *
 * Security invariant: Even in `full-access` mode, irreversible external or financial
 * operations (`git_pr`, `spend`, `destructive_delete`) remain permanently bound to
 * verified `DecisionReceipt` approval (`GOVERNANCE_RECEIPT_NON_REMOVABLE`).
 */

import { createHash, randomUUID } from 'node:crypto';

export type WorkbenchPermissionMode =
  | 'supervised'
  | 'auto-accept-edits'
  | 'policy-auto'
  | 'full-access';

export interface PermissionModeMeta {
  id: WorkbenchPermissionMode;
  label: string;
  shortLabel: string;
  description: string;
  autoApproveReads: boolean;
  autoApproveEdits: boolean;
  autoApproveSafeShell: boolean;
  requiresReceiptForGovernanceGates: true;
}

export const WORKBENCH_PERMISSION_MODES: Record<WorkbenchPermissionMode, PermissionModeMeta> = {
  supervised: {
    id: 'supervised',
    label: 'Supervised (Ask Before Edits & Commands)',
    shortLabel: 'Supervised',
    description: 'Agent proposes file edits and shell commands; you approve each step before execution.',
    autoApproveReads: true,
    autoApproveEdits: false,
    autoApproveSafeShell: false,
    requiresReceiptForGovernanceGates: true,
  },
  'auto-accept-edits': {
    id: 'auto-accept-edits',
    label: 'Auto-Accept Edits (Gate Shell & PRs)',
    shortLabel: 'Auto-Edits',
    description: 'Automatically applies workspace file edits inside the isolated worktree while gating shell commands and PRs.',
    autoApproveReads: true,
    autoApproveEdits: true,
    autoApproveSafeShell: false,
    requiresReceiptForGovernanceGates: true,
  },
  'policy-auto': {
    id: 'policy-auto',
    label: 'Policy-Auto (Verifier-Gated Autonomy)',
    shortLabel: 'Policy-Auto',
    description: 'Runs edits and allowlisted test/build commands inside the worktree automatically; gates PRs and spends via DecisionReceipts.',
    autoApproveReads: true,
    autoApproveEdits: true,
    autoApproveSafeShell: true,
    requiresReceiptForGovernanceGates: true,
  },
  'full-access': {
    id: 'full-access',
    label: 'Full Access (Worktree-Autonomous, Receipts Still Enforced)',
    shortLabel: 'Full Access',
    description: 'Full local worktree autonomy for rapid iteration; financial spends, PR pushes, and destructive actions still require a verified DecisionReceipt.',
    autoApproveReads: true,
    autoApproveEdits: true,
    autoApproveSafeShell: true,
    requiresReceiptForGovernanceGates: true,
  },
};

export const WORKBENCH_ERROR_CODES = {
  THREAD_NOT_FOUND: 'THREAD_NOT_FOUND',
  THREAD_CONFLICTING_BRANCH: 'THREAD_CONFLICTING_BRANCH',
  THREAD_EMPTY_DIFF: 'THREAD_EMPTY_DIFF',
  GOVERNANCE_RECEIPT_NON_REMOVABLE: 'GOVERNANCE_RECEIPT_NON_REMOVABLE',
  PERMISSION_APPROVAL_REQUIRED: 'PERMISSION_APPROVAL_REQUIRED',
  INVALID_COMPARE_VARIANTS: 'INVALID_COMPARE_VARIANTS',
} as const;

export interface WorkbenchDiffFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  patch: string;
}

export interface WorkbenchMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  provider: string;
  model: string;
  content: string;
  createdAt: string;
}

export interface WorkbenchThread {
  threadId: string;
  title: string;
  projectDir: string;
  provider: string;
  model: string;
  permissionMode: WorkbenchPermissionMode;
  branch: string;
  worktreePath: string;
  compareGroupId?: string;
  status: 'idle' | 'running' | 'awaiting_approval' | 'completed';
  messages: WorkbenchMessage[];
  diffFiles: WorkbenchDiffFile[];
  diffSha256: string | null;
  handoffHistory: Array<{ fromProvider: string; fromModel: string; toProvider: string; toModel: string; at: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadActionEvaluation {
  allowed: boolean;
  requiresApproval: boolean;
  code: string;
  reason: string;
  permissionMode: WorkbenchPermissionMode;
}

export interface OneClickPrPlan {
  ok: true;
  threadId: string;
  branch: string;
  baseBranch: string;
  commitMessage: string;
  prTitle: string;
  prBodySummary: string;
  filesChanged: number;
  additions: number;
  deletions: number;
  diffSha256: string;
  preparedAt: string;
}

function slugifyBranchSegment(raw: string): string {
  const s = String(raw || 'thread')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || 'thread';
}

function computeDiffDigest(files: WorkbenchDiffFile[]): string {
  const canonical = files
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions, patch: f.patch }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export class ThreadWorkbenchManager {
  private readonly threads = new Map<string, WorkbenchThread>();

  createThread(input: {
    title: string;
    projectDir: string;
    provider: string;
    model: string;
    permissionMode?: WorkbenchPermissionMode;
    branch?: string;
    compareGroupId?: string;
  }): WorkbenchThread {
    const threadId = `thr_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const branch = input.branch?.trim() || `agent-thread/${slugifyBranchSegment(input.title)}-${threadId.slice(4)}`;
    for (const existing of this.threads.values()) {
      if (existing.branch === branch && existing.status === 'running') {
        throw new Error(`${WORKBENCH_ERROR_CODES.THREAD_CONFLICTING_BRANCH}: Branch "${branch}" is actively locked by running thread ${existing.threadId}.`);
      }
    }
    const mode: WorkbenchPermissionMode = input.permissionMode && WORKBENCH_PERMISSION_MODES[input.permissionMode]
      ? input.permissionMode
      : 'supervised';

    const thread: WorkbenchThread = {
      threadId,
      title: input.title.trim() || 'Untitled Thread',
      projectDir: input.projectDir,
      provider: input.provider,
      model: input.model,
      permissionMode: mode,
      branch,
      worktreePath: `${input.projectDir.replace(/[\\/]+$/, '')}/.agent-os/worktrees/${threadId}`,
      ...(input.compareGroupId ? { compareGroupId: input.compareGroupId } : {}),
      status: 'idle',
      messages: [],
      diffFiles: [],
      diffSha256: null,
      handoffHistory: [],
      createdAt: now,
      updatedAt: now,
    };
    this.threads.set(threadId, thread);
    return thread;
  }

  getThread(threadId: string): WorkbenchThread | undefined {
    return this.threads.get(threadId);
  }

  listThreads(): WorkbenchThread[] {
    return Array.from(this.threads.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  setPermissionMode(threadId: string, mode: WorkbenchPermissionMode): WorkbenchThread {
    const t = this.requireThread(threadId);
    t.permissionMode = WORKBENCH_PERMISSION_MODES[mode] ? mode : 'supervised';
    t.updatedAt = new Date().toISOString();
    return t;
  }

  switchThreadModel(threadId: string, next: { provider: string; model: string }): WorkbenchThread {
    const t = this.requireThread(threadId);
    const now = new Date().toISOString();
    t.handoffHistory.push({
      fromProvider: t.provider,
      fromModel: t.model,
      toProvider: next.provider,
      toModel: next.model,
      at: now,
    });
    t.provider = next.provider;
    t.model = next.model;
    t.updatedAt = now;
    return t;
  }

  appendMessage(threadId: string, role: 'user' | 'assistant' | 'system', content: string): WorkbenchMessage {
    const t = this.requireThread(threadId);
    const msg: WorkbenchMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      role,
      provider: t.provider,
      model: t.model,
      content,
      createdAt: new Date().toISOString(),
    };
    t.messages.push(msg);
    t.updatedAt = msg.createdAt;
    return msg;
  }

  spawnParallelModelCompare(input: {
    prompt: string;
    projectDir: string;
    titlePrefix?: string;
    permissionMode?: WorkbenchPermissionMode;
    variants: Array<{ provider: string; model: string }>;
  }): { compareGroupId: string; threads: WorkbenchThread[] } {
    if (!Array.isArray(input.variants) || input.variants.length < 2 || input.variants.length > 4) {
      throw new Error(`${WORKBENCH_ERROR_CODES.INVALID_COMPARE_VARIANTS}: Parallel compare requires 2 to 4 model variants.`);
    }
    const compareGroupId = `cmp_${randomUUID().slice(0, 8)}`;
    const threads: WorkbenchThread[] = [];
    for (const v of input.variants) {
      const t = this.createThread({
        title: `${input.titlePrefix || 'Compare'} (${v.provider}/${v.model})`,
        projectDir: input.projectDir,
        provider: v.provider,
        model: v.model,
        permissionMode: input.permissionMode ?? 'auto-accept-edits',
        compareGroupId,
      });
      this.appendMessage(t.threadId, 'user', input.prompt);
      threads.push(t);
    }
    return { compareGroupId, threads };
  }

  recordWorktreeDiff(threadId: string, files: WorkbenchDiffFile[]): { diffSha256: string; additions: number; deletions: number } {
    const t = this.requireThread(threadId);
    t.diffFiles = files.map((f) => ({ ...f }));
    t.diffSha256 = files.length > 0 ? computeDiffDigest(t.diffFiles) : null;
    t.updatedAt = new Date().toISOString();
    const additions = t.diffFiles.reduce((acc, f) => acc + Math.max(0, f.additions), 0);
    const deletions = t.diffFiles.reduce((acc, f) => acc + Math.max(0, f.deletions), 0);
    return { diffSha256: t.diffSha256 ?? '', additions, deletions };
  }

  evaluateThreadAction(
    threadId: string,
    action: {
      kind: 'read' | 'file_edit' | 'shell_exec' | 'git_pr' | 'spend' | 'destructive_delete';
      receiptVerified?: boolean;
    },
  ): ThreadActionEvaluation {
    const t = this.requireThread(threadId);
    const meta = WORKBENCH_PERMISSION_MODES[t.permissionMode];

    // Non-removable governance gate: irreversible external / financial / destructive actions ALWAYS require a receipt
    if (action.kind === 'git_pr' || action.kind === 'spend' || action.kind === 'destructive_delete') {
      if (action.receiptVerified) {
        return {
          allowed: true,
          requiresApproval: false,
          code: 'APPROVED_WITH_RECEIPT',
          reason: `Action "${action.kind}" authorized by verified DecisionReceipt.`,
          permissionMode: t.permissionMode,
        };
      }
      return {
        allowed: false,
        requiresApproval: true,
        code: WORKBENCH_ERROR_CODES.GOVERNANCE_RECEIPT_NON_REMOVABLE,
        reason: `Action "${action.kind}" requires a verified human DecisionReceipt even in "${t.permissionMode}" mode.`,
        permissionMode: t.permissionMode,
      };
    }

    if (action.kind === 'read') {
      return {
        allowed: true,
        requiresApproval: false,
        code: 'ALLOW_READ',
        reason: 'Read-only inspection allowed in all modes.',
        permissionMode: t.permissionMode,
      };
    }

    if (action.kind === 'file_edit') {
      if (meta.autoApproveEdits || action.receiptVerified) {
        return {
          allowed: true,
          requiresApproval: false,
          code: 'ALLOW_EDIT',
          reason: `File edits inside isolated worktree ${t.branch} permitted under "${t.permissionMode}".`,
          permissionMode: t.permissionMode,
        };
      }
      return {
        allowed: false,
        requiresApproval: true,
        code: WORKBENCH_ERROR_CODES.PERMISSION_APPROVAL_REQUIRED,
        reason: 'Supervised mode requires approval before modifying workspace files.',
        permissionMode: t.permissionMode,
      };
    }

    // shell_exec
    if (meta.autoApproveSafeShell || action.receiptVerified) {
      return {
        allowed: true,
        requiresApproval: false,
        code: 'ALLOW_SHELL',
        reason: `Allowlisted worktree shell execution permitted under "${t.permissionMode}".`,
        permissionMode: t.permissionMode,
      };
    }
    return {
      allowed: false,
      requiresApproval: true,
      code: WORKBENCH_ERROR_CODES.PERMISSION_APPROVAL_REQUIRED,
      reason: `Mode "${t.permissionMode}" requires approval before running shell commands.`,
      permissionMode: t.permissionMode,
    };
  }

  prepareOneClickPr(
    threadId: string,
    input: { baseBranch?: string; title?: string; decisionReceiptVerified: boolean },
  ): OneClickPrPlan {
    const t = this.requireThread(threadId);
    const gate = this.evaluateThreadAction(threadId, {
      kind: 'git_pr',
      receiptVerified: input.decisionReceiptVerified,
    });
    if (!gate.allowed) {
      throw new Error(`${gate.code}: ${gate.reason}`);
    }
    if (t.diffFiles.length === 0 || !t.diffSha256) {
      throw new Error(`${WORKBENCH_ERROR_CODES.THREAD_EMPTY_DIFF}: Thread ${threadId} has no staged worktree changes to open a PR.`);
    }
    const additions = t.diffFiles.reduce((acc, f) => acc + Math.max(0, f.additions), 0);
    const deletions = t.diffFiles.reduce((acc, f) => acc + Math.max(0, f.deletions), 0);
    const prTitle = input.title?.trim() || `${t.title}`;
    return {
      ok: true,
      threadId: t.threadId,
      branch: t.branch,
      baseBranch: input.baseBranch?.trim() || 'main',
      commitMessage: `feat(thread): ${prTitle}`,
      prTitle,
      prBodySummary: `Automated 1-Click Worktree PR from thread ${t.threadId} (${t.provider}/${t.model}): ${t.diffFiles.length} file(s), +${additions}/-${deletions}, diffSha256=${t.diffSha256}.`,
      filesChanged: t.diffFiles.length,
      additions,
      deletions,
      diffSha256: t.diffSha256,
      preparedAt: new Date().toISOString(),
    };
  }

  private requireThread(threadId: string): WorkbenchThread {
    const t = this.threads.get(threadId);
    if (!t) throw new Error(`${WORKBENCH_ERROR_CODES.THREAD_NOT_FOUND}: Unknown thread "${threadId}".`);
    return t;
  }
}
