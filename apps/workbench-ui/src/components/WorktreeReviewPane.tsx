// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileDiff,
  GitBranch,
  History,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  abandonPublication,
  acknowledgeManualPublication,
  createSelectionPlan,
  extractErrorMessage, fetchJson,
  getPublishOperation,
  getWorktreeReview,
  isApiError,
  listThreadPublications,
  previewPrPublication,
  publishPrWithReceipt,
  resumePublication,
  updateThreadWorkspace,
  type PrPreviewResponse,
  type PublishOperationRecord,
  type RecoverablePublication,
  type SelectionPlanResponse,
  type WorkbenchThreadSummary,
  type WorktreeReviewSnapshot,
} from '../api';
import {
  ACTIVE_WORKSPACE_ID,
  deriveOperationId,
  describeManualPr,
  pickRecoverablePublication,
  recoveryActionForError,
  restorePublication,
  selectionLockedBy,
  type ManualPrDisplay,
  type RestoredPublication,
} from '../workbench-state';

interface WorktreeReviewPaneProps {
  projectUnit?: { endpoint: string; operationId: string; revision: number; refresh: () => Promise<void> };
  threadId: string;
  /** The selected thread as the server returned it (null for the shared workspace). */
  thread: WorkbenchThreadSummary | null;
  onStatus: (msg: string) => void;
  onError: (msg: string | null) => void;
  /** Called with the server's updated record after an explicit workspace recovery. */
  onThreadUpdated?: (thread: WorkbenchThreadSummary) => void;
  /** Number of unfinished publications found for this thread (drives the header's next action). */
  onRecoverableCount?: (count: number) => void;
}

interface WorktreeMissingState {
  worktreePath: string;
  branch: string | null;
  message: string;
}

/** Approve: a new publication. Resume: a fresh approval for an unfinished operation's own terms. */
type ApprovalPurpose = 'publish' | 'resume';

function errorBody(err: unknown): Record<string, unknown> {
  return (isApiError(err) ? (err.response?.data as Record<string, unknown> | undefined) : undefined) ?? {};
}

function errorCode(err: unknown): string | undefined {
  return isApiError(err) ? err.code : undefined;
}

export function WorktreeReviewPane({ projectUnit, threadId, thread, onStatus, onError, onThreadUpdated, onRecoverableCount }: WorktreeReviewPaneProps) {
  const [review, setReview] = useState<WorktreeReviewSnapshot | null>(null);
  const [selectedHunks, setSelectedHunks] = useState<Set<string>>(new Set());
  const [selectedUntracked, setSelectedUntracked] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [plan, setPlan] = useState<SelectionPlanResponse | null>(null);
  const [selection, setSelection] = useState<{
    reviewed_selection_digest: string; files: string[]; retestRequired: boolean;
  } | null>(null);
  const [preview, setPreview] = useState<PrPreviewResponse | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [approvalPurpose, setApprovalPurpose] = useState<ApprovalPurpose>('publish');
  const [baseBranch, setBaseBranch] = useState('main');
  const [destination, setDestination] = useState('origin');
  const [commitMessage, setCommitMessage] = useState('feat(workbench): publish selected hunks');
  const [prTitle, setPrTitle] = useState('');
  const [receiptJson, setReceiptJson] = useState('');
  const [operation, setOperation] = useState<PublishOperationRecord | null>(null);
  const [recovery, setRecovery] = useState<RestoredPublication | null>(null);
  /** Pushed publications waiting for a manual PR: settled, shown as such, never locking the selection. */
  const [manualPrs, setManualPrs] = useState<ManualPrDisplay[]>([]);
  const [worktreeMissing, setWorktreeMissing] = useState<WorktreeMissingState | null>(null);
  const [confirmShared, setConfirmShared] = useState(false);
  const modalRef = useRef<HTMLDivElement | null>(null);

  /** Restore the original plan, staged selection and approved terms of an unfinished publication. */
  const applyRecovery = useCallback((rec: RecoverablePublication) => {
    const restored = restorePublication(rec);
    setRecovery(restored);
    setOperation(rec.operation);
    setSelectedHunks(new Set(restored.hunkIds));
    setSelectedUntracked(new Set(restored.untrackedPaths));
    if (restored.plan) {
      setPlan({
        ok: true,
        action: 'stage-for-pr',
        planId: restored.plan.planId,
        threadId: restored.plan.threadId,
        branch: restored.plan.branch,
        expectedHead: restored.plan.expectedHead,
        hunkIds: restored.plan.hunkIds,
        untrackedPaths: restored.plan.untrackedPaths,
        treeOid: restored.plan.treeOid,
        filesAffected: restored.plan.filesAffected,
        createdAt: restored.plan.createdAt,
      });
    }
    if (restored.terms) {
      setCommitMessage(restored.terms.commitMessage);
      setBaseBranch(restored.terms.baseBranch);
      setDestination(restored.terms.destination);
      setPrTitle(restored.terms.prTitle);
      setPreview({
        ok: true,
        planId: restored.terms.planId,
        treeOid: restored.terms.treeOid,
        publishTerms: restored.terms as unknown as Record<string, unknown>,
        termsDigest: restored.termsDigest,
      });
    }
    return restored;
  }, []);

  /** Ask the server for unfinished publications of this thread (survives reloads and Panel restarts). */
  const discoverRecoverable = useCallback(async (): Promise<RestoredPublication | null> => {
    const { recoverable: list, manualPr } = await listThreadPublications(threadId);
    setManualPrs(manualPr.map(describeManualPr));
    onRecoverableCount?.(list.length);
    const rec = pickRecoverablePublication(list);
    if (!rec) {
      setRecovery(null);
      return null;
    }
    return applyRecovery(rec);
  }, [applyRecovery, onRecoverableCount, threadId]);

  const loadReview = useCallback(async () => {
    setLoading(true);
    onError(null);
    setWorktreeMissing(null);
    setConfirmShared(false);
    setReview(null);
    setSelectedHunks(new Set());
    setSelectedUntracked(new Set());
    setPlan(null);
    setPreview(null);
    setOperation(null);
    setRecovery(null);
    setManualPrs([]);
    try {
      const snap = await getWorktreeReview(threadId);
      setReview(snap);
      setBaseBranch(snap.baseRef === 'HEAD' || snap.baseRef === snap.branch ? 'main' : snap.baseRef || 'main');
      onStatus(`Loaded ${snap.files.length} changed file(s) and ${snap.untrackedFiles.length} untracked file(s).`);
    } catch (err) {
      if (errorCode(err) === 'WORKBENCH_WORKTREE_MISSING') {
        const body = errorBody(err);
        setWorktreeMissing({
          worktreePath: typeof body.worktreePath === 'string' ? body.worktreePath : thread?.worktreePath ?? '',
          branch: typeof body.branch === 'string' ? body.branch : thread?.branch ?? null,
          message: extractErrorMessage(err),
        });
        onStatus('This thread\'s dedicated worktree is missing. Choose how to recover it.');
      } else {
        const msg = extractErrorMessage(err);
        if (/not a git repository|git rev-parse failed/i.test(msg)) {
          onStatus('This workspace is not a Git repository — initialize Git to enable worktree diffs and PR publication.');
        } else {
          onError(`Operation failed: ${msg}`);
          onStatus(`Could not load worktree review: ${msg}`);
        }
      }
    }
    try {
      const restored = await discoverRecoverable();
      if (restored) {
        onStatus(`Found an unfinished publication (${restored.operationId}, stage "${restored.stage}"). Its plan and approved terms were restored.`);
      }
    } catch (err) {
      onError(`Could not check for unfinished publications: ${extractErrorMessage(err)}`);
    } finally {
      setLoading(false);
    }
  }, [discoverRecoverable, onError, onStatus, thread?.branch, thread?.worktreePath, threadId]);

  useEffect(() => {
    void loadReview();
    // Reload only when the selected thread changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId]);

  useEffect(() => {
    if (!previewOpen) return;
    const previous = document.activeElement;
    modalRef.current?.querySelector('button')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewOpen(false);
      if (e.key === 'Tab' && modalRef.current) {
        const els = Array.from(
          modalRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), input, textarea, select'),
        );
        if (els.length === 0) return;
        const first = els[0];
        const last = els[els.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [previewOpen]);

  const selectionLocked = saving || selectionLockedBy(recovery);

  const toggleHunk = (id: string) => {
    if (selectionLocked) return;
    setSelectedHunks((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setPlan(null);
    setPreview(null);
  };

  const toggleUntracked = (path: string) => {
    if (selectionLocked) return;
    setSelectedUntracked((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    setPlan(null);
    setPreview(null);
  };

  const handleWorkspaceRecovery = async (action: 'recreate-worktree' | 'convert-to-shared') => {
    setSaving(true);
    onError(null);
    try {
      const updated = await updateThreadWorkspace(threadId, action);
      onThreadUpdated?.(updated);
      onStatus(action === 'recreate-worktree'
        ? `Recreated the worktree at ${updated.worktreePath} on ${updated.branch ?? 'its branch'}.`
        : `Thread now edits the shared project directory ${updated.projectDir}.`);
      await loadReview();
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleStageSelection = async () => {
    if (!review || selectionLocked) return;
    setSaving(true);
    onError(null);
    try {
      const nextPlan = await createSelectionPlan(threadId, {
        expectedHead: review.headSha,
        hunkIds: Array.from(selectedHunks),
        untrackedPaths: Array.from(selectedUntracked),
        action: 'stage-for-pr',
      });
      if (projectUnit) {
        setPlan(null);
        setSelection(await projectPost<NonNullable<typeof selection>>('preview-selection', {}, nextPlan));
      }
      setPlan(nextPlan);
      setPreview(null);
      setOperation(null);
      onStatus(`Computed immutable exact tree ${nextPlan.treeOid.slice(0, 12)} (${nextPlan.planId}).`);
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const projectPost = async <T,>(action: string, fields: Record<string, unknown> = {}, staged = plan) => {
    if (!projectUnit || !staged) throw new Error('Stage the Project selection first.');
    return fetchJson<T>(projectUnit.endpoint + '/' + action, {
      method: 'POST', body: JSON.stringify({ expected_assignment_revision: projectUnit.revision,
        plan_id: staged.planId, ...fields }),
    });
  };

  const handlePreviewTerms = async () => {
    if (!plan || selectionLocked) return;
    setSaving(true);
    onError(null);
    try {
      if (projectUnit) {
        if (!selection) throw new Error('Stage this selection again.');
        const digest = selection.reviewed_selection_digest;
        const changed = selection.retestRequired;
        const prompt = 'Approve the selected changes as the independent reviewer?\n' + selection.files.join('\n')
          + '\nSHA-256 ' + digest + (changed ? '\nThis selection requires a new isolated test run.' : '')
          + '\nA separate signed approval is required to open a draft PR.';
        if (!window.confirm(prompt)) return;
        const review = { reviewed_selection_digest: digest };
        if (changed) {
          onStatus('Running the approved checks on the exact selection…');
          try {
            await projectPost('retest-selection', { ...review, confirm_review: true });
            setSelection({ ...selection, retestRequired: false });
          } finally {
            await projectUnit.refresh();
          }
        } else {
          await projectPost('review-selection', review);
        }
        const approved = await projectPost<PrPreviewResponse>('preview-draft-pr', {
          destination, base_branch: baseBranch, commit_message: commitMessage, pr_title: prTitle || commitMessage,
        });
        setApprovalPurpose('publish');
        setReceiptJson('');
        setPreview(approved);
        setPreviewOpen(true);
        return;
      }
      const nextPreview = await previewPrPublication(threadId, {
        planId: plan.planId,
        destination,
        baseBranch,
        commitMessage,
        prTitle: prTitle || commitMessage,
      });
      setPreview(nextPreview);
      setApprovalPurpose('publish');
      setPreviewOpen(true);
      onStatus(`Prepared canonical PR publish terms (${nextPreview.termsDigest.slice(0, 12)}…).`);
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const parseReceipt = (): unknown => {
    try {
      return JSON.parse(receiptJson);
    } catch {
      onError('Operation failed: Paste a valid signed DecisionReceipt JSON object.');
      return undefined;
    }
  };

  /** After a resume / publish failure, move the recovery card to the step the server asks for. */
  const applyResumeFailure = (err: unknown) => {
    const next = recoveryActionForError(errorCode(err));
    const body = errorBody(err);
    if (next && recovery) {
      setRecovery({
        ...recovery,
        action: next,
        reason: extractErrorMessage(err),
        termsDigest: typeof body.termsDigest === 'string' ? body.termsDigest : recovery.termsDigest,
        terms: body.publishTerms && typeof body.publishTerms === 'object'
          ? (body.publishTerms as RestoredPublication['terms'])
          : recovery.terms,
      });
      if (next === 'approve-again' && typeof body.termsDigest === 'string') {
        setPreview((prev) => ({
          ok: true,
          planId: prev?.planId ?? recovery.plan?.planId ?? '',
          treeOid: prev?.treeOid ?? recovery.plan?.treeOid ?? '',
          publishTerms: (body.publishTerms as Record<string, unknown> | undefined) ?? prev?.publishTerms ?? {},
          termsDigest: body.termsDigest as string,
        }));
      }
    }
    onError(`Operation failed: ${extractErrorMessage(err)}`);
  };

  const handlePublish = async () => {
    if (!plan || !preview) return;
    const parsedReceipt = parseReceipt();
    if (parsedReceipt === undefined) return;
    setSaving(true);
    onError(null);
    try {
      if (projectUnit) {
        try {
          await projectPost('publish-draft-pr', { decision_receipt: parsedReceipt, confirmed: true });
          setPreviewOpen(false);
          setReceiptJson('');
          onStatus('Draft PR linked. The delivery record is available in Projects.');
        } finally {
          await projectUnit.refresh();
        }
        return;
      }
      if (approvalPurpose === 'resume' && recovery) {
        const op = await resumePublication(threadId, recovery.operationId, parsedReceipt);
        setOperation(op);
        setPreviewOpen(false);
        setReceiptJson('');
        onStatus(`Resumed ${op.operationId} with a fresh approval: stage "${op.stage}".`);
        await discoverRecoverable();
        return;
      }
      // Same plan + same terms => same operation id, so a retry after a lost response cannot open a second PR.
      const operationId = deriveOperationId(plan.planId, preview.termsDigest);
      const op = await publishPrWithReceipt(threadId, {
        operationId,
        planId: plan.planId,
        treeOid: plan.treeOid,
        baseBranch,
        commitMessage,
        prTitle: prTitle || commitMessage,
        destination,
        decisionReceipt: parsedReceipt,
      });
      setOperation(op);
      setPreviewOpen(false);
      setReceiptJson('');
      onStatus(`Publish operation ${op.operationId} reached stage "${op.stage}".`);
      await discoverRecoverable();
    } catch (err) {
      if (approvalPurpose === 'resume') {
        applyResumeFailure(err);
      } else {
        onError(`Operation failed: ${extractErrorMessage(err)}`);
        // The request may have reached the server before the response was lost: look for the operation.
        if (!projectUnit) await discoverRecoverable().catch(() => null);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleResume = async () => {
    if (!recovery) return;
    setSaving(true);
    onError(null);
    try {
      const op = await resumePublication(threadId, recovery.operationId);
      setOperation(op);
      onStatus(`Resumed ${op.operationId}: stage "${op.stage}" (${op.reconciliationStatus}).`);
      await discoverRecoverable();
    } catch (err) {
      applyResumeFailure(err);
    } finally {
      setSaving(false);
    }
  };

  const handleApproveAgain = () => {
    if (!recovery || !recovery.terms) return;
    setApprovalPurpose('resume');
    setReceiptJson('');
    setPreviewOpen(true);
  };

  const handleAbandon = async () => {
    if (!recovery) return;
    setSaving(true);
    onError(null);
    try {
      await abandonPublication(threadId, recovery.operationId);
      onStatus(`Discarded ${recovery.operationId}; nothing had reached the remote. Stage the selection again.`);
      await loadReview();
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
      // The branch turned out to be on the remote: the server moved the operation to "pushed".
      if (errorBody(err).reconciled === true) await discoverRecoverable().catch(() => null);
    } finally {
      setSaving(false);
    }
  };

  /** The operator opens the PR by hand: settle the pushed operation and dismiss its notice. */
  const handleAcknowledgeManualPr = async (operationId: string) => {
    setSaving(true);
    onError(null);
    try {
      await acknowledgeManualPublication(threadId, operationId);
      onStatus(`Dismissed ${operationId}; its branch stays on the remote for your manual PR.`);
      if (recovery?.operationId === operationId) {
        await loadReview();
      } else {
        await discoverRecoverable();
      }
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleRefreshOperation = async () => {
    if (!operation) return;
    setSaving(true);
    onError(null);
    try {
      const op = await getPublishOperation(threadId, operation.operationId);
      setOperation(op);
      onStatus(`Operation ${op.operationId}: stage "${op.stage}" (${op.reconciliationStatus}).`);
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const totalSelected = selectedHunks.size + selectedUntracked.size;
  const targetLabel = threadId === ACTIVE_WORKSPACE_ID
    ? 'Shared workspace'
    : thread
      ? `${thread.title} · ${thread.workspaceMode === 'shared' ? 'shared project directory' : 'dedicated worktree'}`
      : threadId;
  const approvalTitle = approvalPurpose === 'resume'
    ? 'Approve the same operation again (receipt required)'
    : 'Approve exact publish terms (receipt required)';

  return (
    <section className="space-y-4" aria-label="Exact-tree worktree review">
      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <FileDiff size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              <h3 className="truncate text-sm font-semibold">Review: {targetLabel}</h3>
            </div>
            {review && (
              <p className="wb-muted mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px]">
                <GitBranch size={12} aria-hidden="true" />
                <span title="Directory under review">{review.worktreePath}</span>
                <span>
                  {review.workspaceMode === 'dedicated' ? 'branch' : 'checked out'} {review.branch}
                </span>
                <span>HEAD {review.headSha.slice(0, 10)}</span>
                <span>base {review.baseRef}</span>
                {review.stagedPaths.length > 0 && (
                  <span style={{ color: 'var(--wb-warn)' }}>
                    {review.stagedPaths.length} staged file(s) preserved
                  </span>
                )}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className="wb-btn" disabled={loading || saving} onClick={() => void loadReview()}>
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
              {loading ? 'Inspecting…' : 'Refresh Diff'}
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-accent"
              disabled={loading || saving || totalSelected === 0 || !review || selectionLocked}
              onClick={() => void handleStageSelection()}
            >
              <ShieldCheck size={13} aria-hidden="true" />
              {saving ? 'Working…' : `Stage Selected (${totalSelected})`}
            </button>
          </div>
        </div>

        {worktreeMissing && (
          <div
            className="mt-4 rounded-lg border p-3 text-xs"
            role="alert"
            data-recovery="worktree-missing"
            style={{ borderColor: 'var(--wb-warn)', background: 'var(--wb-warn-bg)' }}
          >
            <p className="font-semibold">This thread&apos;s dedicated worktree is missing.</p>
            <p className="wb-muted mt-1">
              Expected at <code className="font-mono">{worktreeMissing.worktreePath}</code>
              {worktreeMissing.branch ? <> on branch <code className="font-mono">{worktreeMissing.branch}</code></> : null}.
              Nothing falls back to the project directory on its own.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="wb-btn wb-btn-accent"
                disabled={saving}
                onClick={() => void handleWorkspaceRecovery('recreate-worktree')}
              >
                Recreate worktree
              </button>
              {!confirmShared ? (
                <button type="button" className="wb-btn" disabled={saving} onClick={() => setConfirmShared(true)}>
                  Use the shared project directory…
                </button>
              ) : (
                <>
                  <span>The thread will then edit the project directory directly, with no branch of its own.</span>
                  <button
                    type="button"
                    className="wb-btn"
                    disabled={saving}
                    onClick={() => void handleWorkspaceRecovery('convert-to-shared')}
                  >
                    Confirm: switch to shared
                  </button>
                  <button type="button" className="wb-btn" disabled={saving} onClick={() => setConfirmShared(false)}>
                    Cancel
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {recovery && (
          <div
            className="mt-4 rounded-lg border p-3 text-xs"
            role="region"
            aria-label="Unfinished publication"
            data-recovery="publication"
            style={{ borderColor: 'var(--wb-warn)', background: 'var(--wb-warn-bg)' }}
          >
            <div className="flex flex-wrap items-center gap-2 font-semibold">
              <History size={14} aria-hidden="true" />
              <span>
                Unfinished publication <code className="font-mono">{recovery.operationId}</code> stopped at stage
                {' '}&quot;{recovery.stage}&quot;
              </span>
            </div>
            <p className="wb-muted mt-1">
              Publication branch <code className="font-mono">{recovery.publishBranch}</code>
              {recovery.plan ? <> · {recovery.hunkIds.length} hunk(s), {recovery.untrackedPaths.length} untracked file(s) staged</> : null}
              {recovery.terms ? <> · &quot;{recovery.terms.commitMessage}&quot; into {recovery.terms.destination}/{recovery.terms.baseBranch}</> : null}
            </p>
            <p className="wb-muted mt-1 font-mono text-[11px]">termsDigest {recovery.termsDigest.slice(0, 24)}…</p>
            {recovery.reason && <p className="mt-1">{recovery.reason}</p>}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {recovery.action === 'resume' && (
                <button type="button" className="wb-btn wb-btn-accent" disabled={saving} onClick={() => void handleResume()}>
                  <RefreshCw size={12} aria-hidden="true" />
                  Resume / Reconcile
                </button>
              )}
              {recovery.action === 'approve-again' && (
                <button type="button" className="wb-btn wb-btn-accent" disabled={saving || !recovery.terms} onClick={handleApproveAgain}>
                  <ShieldCheck size={12} aria-hidden="true" />
                  Approve these terms again
                </button>
              )}
              {recovery.action === 'restage' && recovery.abandonable && (
                <button type="button" className="wb-btn" disabled={saving} onClick={() => void handleAbandon()}>
                  Discard and stage again
                </button>
              )}
              {recovery.action === 'restage' && !recovery.abandonable && (
                <>
                  <span>
                    The branch was already pushed, so it cannot be discarded here. Open a PR from
                    {' '}<code className="font-mono">{recovery.publishBranch}</code> manually.
                  </span>
                  <button
                    type="button"
                    className="wb-btn"
                    disabled={saving}
                    onClick={() => void handleAcknowledgeManualPr(recovery.operationId)}
                  >
                    I&apos;ll open the PR manually
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {manualPrs.map((m) => (
          <div
            key={m.operationId}
            className="mt-4 rounded-lg border p-3 text-xs"
            role="region"
            aria-label="Pushed publication waiting for a manual PR"
            data-publication="manual-pr"
            style={{ borderColor: 'var(--wb-accent)' }}
          >
            <div className="flex flex-wrap items-center gap-2 font-semibold">
              <GitBranch size={14} aria-hidden="true" />
              <span>{m.headline}</span>
            </div>
            <p className="wb-muted mt-1">
              Branch <code className="font-mono">{m.publishBranch}</code> is on {m.destination}; target
              {' '}<code className="font-mono">{m.target}</code> · operation <code className="font-mono">{m.operationId}</code>
            </p>
            <p className="mt-1">{m.instruction}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {m.compareUrl && (
                <a className="wb-btn" href={m.compareUrl} target="_blank" rel="noreferrer">Open the PR manually</a>
              )}
              <button type="button" className="wb-btn" disabled={saving} onClick={() => void handleAcknowledgeManualPr(m.operationId)}>
                Dismiss
              </button>
            </div>
          </div>
        ))}

        {plan && !recovery && (
          <div
            className="mt-4 rounded-lg border p-3 text-xs"
            style={{ borderColor: 'var(--wb-success)', background: 'rgba(52, 211, 153, 0.08)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium" style={{ color: 'var(--wb-success)' }}>
                <CheckCircle2 size={14} aria-hidden="true" />
                <span>Immutable tree computed without modifying your working tree or index</span>
              </div>
              <code className="font-mono text-[11px]">treeOid: {plan.treeOid.slice(0, 16)}…</code>
            </div>

            <div className="mt-3 grid gap-2 sm:grid-cols-3">
              <label className="flex flex-col gap-1">
                <span className="wb-muted text-[11px]">Destination remote</span>
                {review?.remotes && review.remotes.length > 0 ? (
                  <select
                    value={destination}
                    onChange={(e) => setDestination(e.target.value)}
                    aria-label="Destination git remote"
                    className="wb-panel-alt rounded border px-2 py-1 font-mono text-xs"
                  >
                    {!review.remotes.includes(destination) && <option value={destination} disabled>{destination}</option>}
                    {review.remotes.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={destination}
                    onChange={(e) => setDestination(e.target.value)}
                    aria-label="Destination git remote"
                    className="wb-panel-alt rounded border px-2 py-1 font-mono text-xs"
                  />
                )}
              </label>
              <label className="flex flex-col gap-1">
                <span className="wb-muted text-[11px]">Base branch</span>
                <input
                  type="text"
                  value={baseBranch}
                  onChange={(e) => setBaseBranch(e.target.value)}
                  className="wb-panel-alt rounded border px-2 py-1 font-mono text-xs"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="wb-muted text-[11px]">Commit message</span>
                <input
                  type="text"
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  className="wb-panel-alt rounded border px-2 py-1 text-xs"
                />
              </label>
            </div>

            {projectUnit && selection?.retestRequired && (
              <p role="status" className="mt-3 text-xs" style={{ color: 'var(--wb-warn)' }}>
                The prior test pass does not cover these changes. Retest before signing.
              </p>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="wb-btn wb-btn-accent"
                disabled={saving || !commitMessage.trim() || !destination.trim() || (!!projectUnit && !selection)}
                onClick={() => void handlePreviewTerms()}
              >
                {projectUnit ? (selection?.retestRequired ? 'Review and retest selection' : 'Review selection and preview draft PR')
                  : 'Preview Exact PR Terms & Digest'}
              </button>
              <input
                type="text"
                value={prTitle}
                onChange={(e) => setPrTitle(e.target.value)}
                placeholder="Optional PR title"
                aria-label="Optional PR title"
                className="wb-panel-alt min-w-[200px] flex-1 rounded border px-2 py-1 text-xs"
              />
            </div>
          </div>
        )}

        {operation && (
          <div className="wb-panel-alt mt-4 rounded-lg border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">
                Operation <code className="font-mono">{operation.operationId}</code> · Stage:{' '}
                <span style={{ color: operation.stage === 'completed' ? 'var(--wb-success)' : 'var(--wb-warn)' }}>
                  {operation.stage}
                </span>
              </span>
              <button type="button" className="wb-btn px-2 py-1" disabled={saving} onClick={() => void handleRefreshOperation()}>
                Refresh status
              </button>
            </div>
            <dl className="mt-2 grid gap-1 font-mono text-[11px] sm:grid-cols-2">
              <div><dt className="wb-muted inline">branch: </dt><dd className="inline">{operation.publishBranch}</dd></div>
              <div><dt className="wb-muted inline">commit: </dt><dd className="inline">{operation.commitSha?.slice(0, 12) ?? 'pending'}</dd></div>
              <div><dt className="wb-muted inline">treeOid: </dt><dd className="inline">{operation.treeOid.slice(0, 12)}</dd></div>
              <div><dt className="wb-muted inline">reconcile: </dt><dd className="inline">{operation.reconciliationStatus}</dd></div>
            </dl>
            {operation.prUrl && (
              <p className="mt-2">
                PR: <a className="underline" href={operation.prUrl} target="_blank" rel="noreferrer">{operation.prUrl}</a>
              </p>
            )}
            {!operation.prUrl && operation.prStatus === 'manual_required' && (
              <p className="mt-2" role="status">
                Branch pushed, but no PR was opened: the remote is not on github.com or no GitHub token is
                available (GH_TOKEN, GITHUB_TOKEN or <code>gh auth login</code>).{' '}
                {operation.compareUrl ? (
                  <a className="underline" href={operation.compareUrl} target="_blank" rel="noreferrer">Open the PR manually</a>
                ) : (
                  <>Open a PR from <code className="font-mono">{operation.publishBranch}</code> manually.</>
                )}{' '}
                Resume the operation later to retry automatic PR creation.
              </p>
            )}
          </div>
        )}
      </div>

      {/* Changed files & selectable hunks */}
      {review && review.files.length === 0 && review.untrackedFiles.length === 0 && (
        <div className="wb-panel rounded-xl border p-6 text-center text-xs wb-muted">
          No modified or untracked files in this worktree right now.
        </div>
      )}

      {review?.files.map((file) => (
        <article key={file.path} className="wb-panel overflow-hidden rounded-xl border">
          <header
            className="wb-panel-alt flex items-center justify-between border-b px-4 py-2 text-xs"
            style={{ borderColor: 'var(--wb-border)' }}
          >
            <div className="flex items-center gap-2">
              <code className="font-mono font-medium">{file.path}</code>
              <span className="wb-muted rounded border px-1.5 py-0.5 text-[10px]" style={{ borderColor: 'var(--wb-border)' }}>
                {file.status}
              </span>
              {file.staged && (
                <span className="rounded border px-1.5 py-0.5 text-[10px]" style={{ borderColor: 'var(--wb-warn)', color: 'var(--wb-warn)' }}>
                  has staged edits
                </span>
              )}
            </div>
            <span className="wb-muted text-[11px]">{file.hunks.length} hunk(s)</span>
          </header>

          <div className="divide-y" style={{ borderColor: 'var(--wb-border)' }}>
            {file.hunks.map((hunk) => {
              const checked = selectedHunks.has(hunk.hunkId);
              return (
                <div key={hunk.hunkId} className="p-3">
                  <label className="mb-2 flex cursor-pointer items-center justify-between gap-2 text-xs">
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={selectionLocked}
                        onChange={() => toggleHunk(hunk.hunkId)}
                      />
                      <code className="font-mono text-[11px]">{hunk.header}</code>
                      {hunk.redacted && (
                        <span className="flex items-center gap-1 text-[10px]" style={{ color: 'var(--wb-warn)' }}>
                          <AlertTriangle size={11} aria-hidden="true" /> redacted display
                        </span>
                      )}
                    </span>
                    <span className="font-mono text-[11px]">
                      <span style={{ color: 'var(--wb-success)' }}>+{hunk.additions}</span>{' '}
                      <span style={{ color: 'var(--wb-danger)' }}>-{hunk.deletions}</span>
                    </span>
                  </label>
                  <pre
                    className="max-h-64 overflow-x-auto rounded-lg border p-2.5 font-mono text-[11px] leading-relaxed"
                    style={{ background: 'var(--wb-bg)', borderColor: 'var(--wb-border)' }}
                  >
                    {hunk.displayPatch}
                  </pre>
                </div>
              );
            })}
          </div>
        </article>
      ))}

      {review && review.untrackedFiles.length > 0 && (
        <article className="wb-panel overflow-hidden rounded-xl border">
          <header
            className="wb-panel-alt border-b px-4 py-2 text-xs font-semibold"
            style={{ borderColor: 'var(--wb-border)' }}
          >
            Untracked Files ({review.untrackedFiles.length})
          </header>
          <div className="divide-y" style={{ borderColor: 'var(--wb-border)' }}>
            {review.untrackedFiles.map((uf) => (
              <div key={uf.path} className="p-3">
                <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selectedUntracked.has(uf.path)}
                      disabled={selectionLocked}
                      onChange={() => toggleUntracked(uf.path)}
                    />
                    <code className="font-mono">{uf.path}</code>
                  </span>
                  <span className="wb-muted font-mono text-[11px]">{uf.bytes} B</span>
                </label>
                {uf.displayPreview && (
                  <pre
                    className="mt-2 max-h-40 overflow-x-auto rounded-lg border p-2 font-mono text-[11px]"
                    style={{ background: 'var(--wb-bg)', borderColor: 'var(--wb-border)' }}
                  >
                    {uf.displayPreview}
                  </pre>
                )}
              </div>
            ))}
          </div>
        </article>
      )}

      {/* Focus-trapped Exact PR Terms & Receipt Modal */}
      {previewOpen && preview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPreviewOpen(false);
          }}
        >
          <div
            ref={modalRef}
            role="dialog"
            aria-modal="true"
            aria-label={approvalTitle}
            className="wb-panel w-full max-w-2xl max-h-full overflow-auto rounded-xl border p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">{approvalTitle}</h3>
              <button type="button" className="wb-btn px-2 py-1" onClick={() => setPreviewOpen(false)} aria-label="Close modal">
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <p className="wb-muted mt-1 text-xs">
              {approvalPurpose === 'resume'
                ? <>This approves the unfinished operation <code>{recovery?.operationId}</code> on its original branch; nothing is re-staged.</>
                : <>Server verifies the signed <code>DecisionReceipt</code> cryptographically against this exact{' '}
                  <code>termsDigest</code> before creating any commit, push, or PR.</>}
            </p>
            {preview.trustedSignerConfigured === false && (
              <p id="wb-untrusted-signer-alert" className="mt-2 rounded border px-2 py-1.5 text-xs" role="alert" style={{ borderColor: 'var(--wb-warn)' }}>
                No trusted receipt signer is configured, so publishing will be refused. Set{' '}
                <code>AGENT_OS_WORKBENCH_TRUSTED_SIGNERS</code> to the approver&apos;s public key and restart the Panel.
              </p>
            )}
            <div className="wb-panel-alt mt-3 break-all rounded-lg border p-2.5 font-mono text-[11px]">
              termsDigest: {preview.termsDigest}
            </div>
            <pre
              className="mt-2 max-h-44 overflow-auto rounded-lg border p-2.5 font-mono text-[11px]"
              style={{ background: 'var(--wb-bg)', borderColor: 'var(--wb-border)' }}
            >
              {JSON.stringify(preview.publishTerms, null, 2)}
            </pre>

            <p className="wb-muted mt-3 text-[11px]">
              Operation ID:{' '}
              <code className="font-mono">
                {projectUnit ? projectUnit.operationId : approvalPurpose === 'resume' && recovery
                  ? recovery.operationId
                  : plan ? deriveOperationId(plan.planId, preview.termsDigest) : '—'}
              </code>{' '}
              (fixed for this plan and these terms, so a retry never starts a second publication)
            </p>

            <label className="mt-3 flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Signed DecisionReceipt JSON ({projectUnit ? 'Ed25519' : 'ed25519 or es256'})</span>
              <textarea
                rows={4}
                value={receiptJson}
                onChange={(e) => setReceiptJson(e.target.value)}
                aria-describedby={preview.trustedSignerConfigured === false ? 'wb-untrusted-signer-alert' : undefined}
                placeholder='{"payload":{"version":1,...},"payload_digest":"...","signer":{...},"signature":"..."}'
                className="wb-panel-alt rounded border p-2 font-mono text-[11px]"
              />
            </label>

            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="wb-btn" onClick={() => setPreviewOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-accent"
                disabled={saving || !receiptJson.trim()}
                onClick={() => void handlePublish()}
              >
                <ShieldCheck size={13} aria-hidden="true" />
                {saving
                  ? 'Verifying…'
                  : projectUnit ? 'Verify receipt and open draft PR' : approvalPurpose === 'resume' ? 'Verify Receipt & Resume' : 'Verify Receipt & Publish PR'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
