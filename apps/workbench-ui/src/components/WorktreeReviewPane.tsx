// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileDiff,
  GitBranch,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  createSelectionPlan,
  extractErrorMessage,
  getPublishOperation,
  getWorktreeReview,
  previewPrPublication,
  publishPrWithReceipt,
  type PrPreviewResponse,
  type PublishOperationRecord,
  type SelectionPlanResponse,
  type WorktreeReviewSnapshot,
} from '../api';

interface WorktreeReviewPaneProps {
  threadId: string;
  onStatus: (msg: string) => void;
  onError: (msg: string | null) => void;
}

export function WorktreeReviewPane({ threadId, onStatus, onError }: WorktreeReviewPaneProps) {
  const [review, setReview] = useState<WorktreeReviewSnapshot | null>(null);
  const [selectedHunks, setSelectedHunks] = useState<Set<string>>(new Set());
  const [selectedUntracked, setSelectedUntracked] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [plan, setPlan] = useState<SelectionPlanResponse | null>(null);
  const [preview, setPreview] = useState<PrPreviewResponse | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [baseBranch, setBaseBranch] = useState('main');
  const [destination, setDestination] = useState('origin');
  const [commitMessage, setCommitMessage] = useState('feat(workbench): publish selected hunks');
  const [prTitle, setPrTitle] = useState('');
  const [operationId, setOperationId] = useState('');
  const [receiptJson, setReceiptJson] = useState('');
  const [operation, setOperation] = useState<PublishOperationRecord | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);

  const loadReview = useCallback(async () => {
    setLoading(true);
    onError(null);
    try {
      const snap = await getWorktreeReview(threadId);
      setReview(snap);
      setBaseBranch(snap.baseRef || 'main');
      setSelectedHunks(new Set());
      setSelectedUntracked(new Set());
      setPlan(null);
      setPreview(null);
      onStatus(`Loaded ${snap.files.length} changed file(s) and ${snap.untrackedFiles.length} untracked file(s).`);
    } catch (err) {
      const msg = extractErrorMessage(err);
      onError(`Operation failed: ${msg}`);
      onStatus(`Could not load worktree review: ${msg}`);
    } finally {
      setLoading(false);
    }
  }, [onError, onStatus, threadId]);

  useEffect(() => {
    void loadReview();
  }, [loadReview]);

  useEffect(() => {
    if (!previewOpen) return;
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
    return () => window.removeEventListener('keydown', onKey);
  }, [previewOpen]);

  const toggleHunk = (id: string) => {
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
    setSelectedUntracked((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    setPlan(null);
    setPreview(null);
  };

  const handleStageSelection = async () => {
    if (!review) return;
    setSaving(true);
    onError(null);
    try {
      const nextPlan = await createSelectionPlan(threadId, {
        expectedHead: review.headSha,
        hunkIds: Array.from(selectedHunks),
        untrackedPaths: Array.from(selectedUntracked),
        action: 'stage-for-pr',
      });
      setPlan(nextPlan);
      setPreview(null);
      setOperationId(`op_${crypto.randomUUID().slice(0, 12)}`);
      onStatus(`Computed immutable exact tree ${nextPlan.treeOid.slice(0, 12)} (${nextPlan.planId}).`);
    } catch (err) {
      const msg = extractErrorMessage(err);
      onError(`Operation failed: ${msg}`);
    } finally {
      setSaving(false);
    }
  };

  const handlePreviewTerms = async () => {
    if (!plan) return;
    setSaving(true);
    onError(null);
    try {
      const nextPreview = await previewPrPublication(threadId, {
        planId: plan.planId,
        destination,
        baseBranch,
        commitMessage,
        prTitle: prTitle || commitMessage,
      });
      setPreview(nextPreview);
      setPreviewOpen(true);
      onStatus(`Prepared canonical PR publish terms (${nextPreview.termsDigest.slice(0, 12)}…).`);
    } catch (err) {
      const msg = extractErrorMessage(err);
      onError(`Operation failed: ${msg}`);
    } finally {
      setSaving(false);
    }
  };

  const handlePublish = async () => {
    if (!plan || !preview) return;
    let parsedReceipt: unknown;
    try {
      parsedReceipt = JSON.parse(receiptJson);
    } catch {
      onError('Operation failed: Paste a valid signed DecisionReceipt JSON object before publishing.');
      return;
    }
    setSaving(true);
    onError(null);
    try {
      const op = await publishPrWithReceipt(threadId, {
        operationId: operationId.trim() || `op_${crypto.randomUUID().slice(0, 12)}`,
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
      onStatus(`Publish operation ${op.operationId} reached stage "${op.stage}".`);
    } catch (err) {
      const msg = extractErrorMessage(err);
      onError(`Operation failed: ${msg}`);
    } finally {
      setSaving(false);
    }
  };

  const handleReconcile = async () => {
    if (!operationId.trim()) return;
    setSaving(true);
    onError(null);
    try {
      const op = await getPublishOperation(threadId, operationId.trim());
      setOperation(op);
      onStatus(`Reconciled ${op.operationId}: stage=${op.stage} (${op.reconciliationStatus}).`);
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const totalSelected = selectedHunks.size + selectedUntracked.size;

  return (
    <section className="space-y-4" aria-label="Exact-tree worktree review">
      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <FileDiff size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              <h3 className="text-sm font-semibold">Exact-Tree Worktree Review ({threadId})</h3>
            </div>
            {review && (
              <p className="wb-muted mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px]">
                <GitBranch size={12} aria-hidden="true" />
                <span>{review.branch}</span>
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
              disabled={loading || saving || totalSelected === 0}
              onClick={() => void handleStageSelection()}
            >
              <ShieldCheck size={13} aria-hidden="true" />
              {saving ? 'Computing Tree…' : `Stage Selected (${totalSelected})`}
            </button>
          </div>
        </div>

        {plan && (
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

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="wb-btn wb-btn-accent"
                disabled={saving || !commitMessage.trim() || !destination.trim()}
                onClick={() => void handlePreviewTerms()}
              >
                Preview Exact PR Terms &amp; Digest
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
              <button type="button" className="wb-btn px-2 py-1" disabled={saving} onClick={() => void handleReconcile()}>
                Reconcile Checkpoint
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
                Re-run publish with the same operation ID to retry automatic PR creation.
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
            aria-label="Exact PR publication terms and DecisionReceipt"
            className="wb-panel w-full max-w-2xl rounded-xl border p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Approve Exact Publish Terms (Receipt Required)</h3>
              <button type="button" className="wb-btn px-2 py-1" onClick={() => setPreviewOpen(false)} aria-label="Close modal">
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <p className="wb-muted mt-1 text-xs">
              Server verifies the signed <code>DecisionReceipt</code> cryptographically against this exact{' '}
              <code>termsDigest</code> before creating any commit, push, or PR.
            </p>
            {preview.trustedSignerConfigured === false && (
              <p className="mt-2 rounded border px-2 py-1.5 text-xs" role="alert" style={{ borderColor: 'var(--wb-warn)' }}>
                No trusted receipt signer is configured, so publishing will be refused. Set{' '}
                <code>AGENT_OS_WORKBENCH_TRUSTED_SIGNERS</code> to the approver&apos;s public key and restart the Panel.
              </p>
            )}
            <div className="wb-panel-alt mt-3 rounded-lg border p-2.5 font-mono text-[11px]">
              termsDigest: {preview.termsDigest}
            </div>
            <pre
              className="mt-2 max-h-44 overflow-auto rounded-lg border p-2.5 font-mono text-[11px]"
              style={{ background: 'var(--wb-bg)', borderColor: 'var(--wb-border)' }}
            >
              {JSON.stringify(preview.publishTerms, null, 2)}
            </pre>

            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs">
                <span className="wb-muted text-[11px]">Operation ID (idempotency key)</span>
                <input
                  type="text"
                  value={operationId}
                  onChange={(e) => setOperationId(e.target.value)}
                  className="wb-panel-alt rounded border px-2 py-1 font-mono text-xs"
                />
              </label>
            </div>

            <label className="mt-3 flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Signed DecisionReceipt JSON (ed25519 or es256)</span>
              <textarea
                rows={4}
                value={receiptJson}
                onChange={(e) => setReceiptJson(e.target.value)}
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
                {saving ? 'Verifying & Publishing…' : 'Verify Receipt & Publish PR'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
